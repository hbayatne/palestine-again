// paper-report.mjs
// Paper profit/loss from a decision log. Replays paper trade events in order
// (average-cost, long-only) and reports realized P&L on sells plus unrealized
// P&L for whatever is still open. Live sends are ignored.
//
// Accepts either an array of records or a decision log `{ readAll() }`.
// This module does not place orders and does not touch a broker.

const TRADE_KINDS = new Set(["ENTER", "EXIT", "SCALE_OUT", "PAPER_FILL"]);

export function paperPnlReport(source, opts = {}) {
  const records = normalize(source);
  const marks = opts.marks || {};
  const warnings = [];
  for (const rec of records) {
    if (rec && typeof rec === "object" && rec.malformed) {
      warnings.push({ symbol: "", reason: "malformed-record" });
    }
  }
  // Executor PAPER_FILL rows are the fills that actually hit the paper book.
  // If any exist, decision-log ENTER/EXIT rows for the same run are proposals
  // and must not be added again.
  const bookSource = records.some(isPaperFill) ? "fills" : "decisions";
  /** @type {Map<string, {symbol: string, shares: number, avgPrice: number, realized: number, buys: number, sells: number}>} */
  const book = new Map();
  const closedTrades = [];
  const applied = [];
  let counted = 0;
  let fees = 0;

  for (const rec of records) {
    const ev = toEvent(rec, warnings, bookSource);
    if (!ev) continue;
    const result = applyEvent(book, ev, closedTrades, warnings);
    if (!result) continue;
    counted += 1;
    fees += result.fee;
    applied.push({
      day: ev.day,
      realized: result.pnl,
      endShares: totalShares(book),
    });
  }

  const openPositions = [];
  let unrealized = 0;
  for (const pos of book.values()) {
    if (pos.shares <= 0) continue;
    const mark = markFor(marks, pos.symbol);
    const row = {
      symbol: pos.symbol,
      shares: pos.shares,
      avgPrice: pos.avgPrice,
      mark,
      unrealized: mark == null ? null : round2((mark - pos.avgPrice) * pos.shares),
    };
    openPositions.push(row);
    if (row.unrealized != null) unrealized += row.unrealized;
  }

  const realizedPnl = round2(closedTrades.reduce((s, t) => s + t.pnl, 0));
  const unrealizedPnl = round2(unrealized);
  const byDay = buildByDay(applied, opts.through, warnings);
  const bySymbol = {};
  for (const pos of book.values()) {
    const open = openPositions.find((p) => p.symbol === pos.symbol);
    bySymbol[pos.symbol] = {
      realizedPnl: round2(pos.realized),
      unrealizedPnl: open?.unrealized == null ? 0 : open.unrealized,
      openShares: pos.shares,
      avgPrice: pos.shares > 0 ? pos.avgPrice : 0,
      buys: pos.buys,
      sells: pos.sells,
    };
  }

  return {
    realizedPnl,
    unrealizedPnl,
    totalPnl: round2(realizedPnl + unrealizedPnl),
    fees: round2(fees),
    closedTrades,
    openPositions,
    bySymbol,
    byDay,
    bookSource,
    warnings,
    counted,
  };
}

export function formatPaperPnlReport(report) {
  const lines = [
    "Paper P&L",
    `realized: ${money(report.realizedPnl)}`,
    `unrealized: ${money(report.unrealizedPnl)}`,
    `total: ${money(report.totalPnl)}`,
    "closed:",
  ];
  if (!report.closedTrades.length) lines.push("  (none)");
  for (const t of report.closedTrades) {
    lines.push(
      `  ${t.symbol} ${fmtShares(t.shares)} @ ${fmtPx(t.entry)} -> ${fmtPx(t.exit)}  pnl ${money(t.pnl)}`
    );
  }
  lines.push("open:");
  if (!report.openPositions.length) lines.push("  (none)");
  for (const p of report.openPositions) {
    const mark = p.mark == null ? "unmarked" : `mark ${fmtPx(p.mark)}  uPnL ${money(p.unrealized)}`;
    lines.push(`  ${p.symbol} ${fmtShares(p.shares)} @ ${fmtPx(p.avgPrice)}  ${mark}`);
  }
  lines.push("days:");
  if (!report.byDay?.length) lines.push("  (none)");
  for (const d of report.byDay || []) {
    const tag = d.zeroPosition ? " zero-position" : "";
    lines.push(`  ${d.day} realized ${money(d.realizedPnl)} open ${fmtShares(d.openShares)}${tag}`);
  }
  if (report.warnings.length) {
    lines.push("warnings:");
    for (const w of report.warnings) lines.push(`  ${w.symbol || "-"} ${w.reason}`);
  }
  return lines.join("\n");
}

function normalize(source) {
  if (Array.isArray(source)) return source;
  if (source && typeof source.readAll === "function") return source.readAll();
  throw new TypeError("paperPnlReport expects a decision log or an array of records");
}

// A record is a paper trade when it is a PAPER_FILL, or an ENTER / EXIT /
// SCALE_OUT that was not logged from a live cycle (dryRun:false).
// SENT and live:true rows are real-money events and are skipped.
function isPaperFill(rec) {
  return !!rec && rec.kind === "PAPER_FILL" && rec.live !== true && rec.paper !== false;
}

function toEvent(rec, warnings, bookSource) {
  if (!rec || typeof rec !== "object") return null;
  if (rec.malformed) return null;
  if (rec.live === true || rec.kind === "SENT") return null;
  if (!TRADE_KINDS.has(rec.kind)) return null;
  if (rec.paper === false) return null;
  if (bookSource === "fills" && rec.kind !== "PAPER_FILL") return null;
  // dryRun:false is a live-mode decision (placed or withheld). It is not paper.
  // Omitted dryRun stays paper so a bare ENTER/EXIT row still counts.
  // PAPER_FILL is an explicit paper fill and ignores dryRun.
  if (rec.kind !== "PAPER_FILL" && flag(rec.dryRun) === false) return null;

  const symbol = String(rec.symbol || "").trim().toUpperCase();
  const orderSide = direction(rec);
  const sized = eventSize(rec);
  const price = eventPrice(rec, orderSide);
  const fee = eventFee(rec, price, sized.shares);
  if (!symbol || !orderSide) {
    warnings.push({ symbol, reason: "unreadable-trade", kind: rec.kind });
    return null;
  }
  if (rec.side === "SHORT" || rec.positionSide === "SHORT") {
    warnings.push({ symbol, reason: "short-not-allowed", kind: rec.kind });
    return null;
  }
  if (sized.error) {
    warnings.push({ symbol, reason: sized.error, kind: rec.kind });
    return null;
  }
  if (!Number.isFinite(sized.shares) || sized.shares <= 0 || !Number.isFinite(price) || price <= 0) {
    warnings.push({ symbol, reason: "missing-price-or-size", kind: rec.kind });
    return null;
  }
  if (!Number.isFinite(fee) || fee < 0) {
    warnings.push({ symbol, reason: "bad-fee", kind: rec.kind });
    return null;
  }
  const day = dayKey(rec.ts);
  if (rec.ts && !day) warnings.push({ symbol, reason: "bad-timestamp", kind: rec.kind });
  return { symbol, orderSide, shares: sized.shares, price, fee, ts: rec.ts || null, day, kind: rec.kind };
}

// Prefer the filled amount over the requested amount. A zero fill is not a trade.
function eventSize(rec) {
  const requested = num(rec.shares ?? rec.quantity);
  const filled = num(rec.filled_quantity ?? rec.filledShares ?? rec.fill_qty);
  if (filled != null) {
    if (!Number.isFinite(filled) || filled < 0) return { error: "bad-quantity", shares: NaN };
    if (filled === 0) return { error: "zero-fill", shares: 0 };
    if (requested != null && Number.isFinite(requested) && filled > requested + 1e-8) {
      return { error: "fill-exceeds-order", shares: NaN };
    }
    return { shares: filled };
  }
  return { shares: requested == null ? NaN : requested };
}

function eventFee(rec, price, shares) {
  if (rec.fee != null && rec.fee !== "") return Number(rec.fee);
  if (rec.fee_pct != null && rec.fee_pct !== "") {
    const pct = Number(rec.fee_pct);
    if (!Number.isFinite(pct) || !Number.isFinite(price) || !Number.isFinite(shares)) return NaN;
    return price * shares * pct;
  }
  return 0;
}

function direction(rec) {
  if (rec.order_side === "buy" || rec.order_side === "sell") return rec.order_side;
  if (rec.side === "buy" || rec.side === "sell") return rec.side;
  const kind = rec.type || rec.kind;
  if (kind === "ENTER") return "buy";
  if (kind === "EXIT" || kind === "SCALE_OUT") return "sell";
  return null;
}

function eventPrice(rec, orderSide) {
  if (rec.price != null && rec.price !== "") {
    const n = Number(rec.price);
    if (Number.isFinite(n)) return n;
  }
  if (rec.fill_price != null && rec.fill_price !== "") {
    const n = Number(rec.fill_price);
    if (Number.isFinite(n)) return n;
  }
  if (orderSide === "buy" && rec.entry != null && rec.entry !== "") return Number(rec.entry);
  if (rec.limit_price != null && rec.limit_price !== "") return Number(rec.limit_price);
  return NaN;
}

function applyEvent(book, ev, closedTrades, warnings) {
  const pos = book.get(ev.symbol) || {
    symbol: ev.symbol, shares: 0, avgPrice: 0, realized: 0, buys: 0, sells: 0,
  };
  if (ev.orderSide === "buy") {
    // Fee is part of what the cash account paid, so it sits in the average cost.
    const cost = ev.price * ev.shares + ev.fee;
    const newShares = pos.shares + ev.shares;
    pos.avgPrice = newShares > 0 ? ((pos.avgPrice * pos.shares) + cost) / newShares : ev.price;
    pos.shares = cleanShares(newShares);
    pos.buys += 1;
    book.set(ev.symbol, pos);
    return { pnl: 0, fee: ev.fee };
  }

  if (pos.shares <= 0) {
    warnings.push({ symbol: ev.symbol, reason: "sell-without-position", kind: ev.kind });
    book.set(ev.symbol, pos);
    return null;
  }
  const qty = Math.min(ev.shares, pos.shares);
  if (qty + 1e-8 < ev.shares) {
    warnings.push({ symbol: ev.symbol, reason: "sell-exceeds-position", kind: ev.kind });
  }
  // A partial sell pays only its share of the fee.
  const fee = ev.shares > 0 ? ev.fee * (qty / ev.shares) : 0;
  const entry = pos.avgPrice;
  const pnl = round2((ev.price * qty - fee) - entry * qty);
  pos.realized += pnl;
  pos.shares = cleanShares(pos.shares - qty);
  pos.sells += 1;
  if (pos.shares <= 0) pos.avgPrice = 0;
  book.set(ev.symbol, pos);
  closedTrades.push({
    symbol: ev.symbol,
    shares: qty,
    entry: round4(entry),
    exit: ev.price,
    fee: round2(fee),
    pnl,
    ts: ev.ts,
    kind: ev.kind,
  });
  return { pnl, fee };
}

function totalShares(book) {
  let n = 0;
  for (const pos of book.values()) if (pos.shares > 0) n += pos.shares;
  return cleanShares(n);
}

// One row per calendar day from the first dated fill through the last, plus an
// optional `through` date so a flat book still shows the empty days after the
// last trade. A day with no trades and no open shares is a zero-position day
// and contributes $0. Undated fills stay in the totals but not on the calendar.
function buildByDay(applied, through, warnings) {
  const dated = applied.filter((e) => e.day);
  if (!dated.length && !through) return [];
  const groups = [];
  for (const e of dated) {
    const prev = groups[groups.length - 1];
    if (prev && e.day < prev.day) warnings.push({ symbol: "", reason: "dates-out-of-order" });
    if (!prev || prev.day !== e.day) groups.push({ day: e.day, realized: 0, endShares: e.endShares, trades: 0 });
    const cur = groups[groups.length - 1];
    cur.realized = round2(cur.realized + e.realized);
    cur.endShares = e.endShares;
    cur.trades += 1;
  }

  const out = [];
  let carried = 0;
  let prevDay = null;
  for (const g of groups) {
    if (prevDay) {
      for (const day of daysBetween(prevDay, g.day)) {
        out.push(dayRow(day, 0, carried, 0));
      }
    }
    out.push(dayRow(g.day, g.realized, g.endShares, g.trades));
    carried = g.endShares;
    prevDay = g.day;
  }
  const end = dayKey(through);
  if (through && !end) warnings.push({ symbol: "", reason: "bad-through-date" });
  if (end && prevDay && end > prevDay) {
    for (const day of daysBetween(prevDay, end)) out.push(dayRow(day, 0, carried, 0));
    out.push(dayRow(end, 0, carried, 0));
  } else if (end && !prevDay) {
    out.push(dayRow(end, 0, 0, 0));
  }
  return out;
}

function dayRow(day, realizedPnl, openShares, trades) {
  return {
    day,
    realizedPnl: round2(realizedPnl),
    openShares,
    trades,
    zeroPosition: openShares === 0 && trades === 0,
  };
}

function dayKey(ts) {
  if (ts == null || ts === "") return null;
  if (typeof ts === "string" && /^\d{4}-\d{2}-\d{2}$/.test(ts)) return ts;
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

function daysBetween(start, end) {
  const out = [];
  let cur = addDay(start);
  while (cur && cur < end) {
    out.push(cur);
    cur = addDay(cur);
  }
  return out;
}

function addDay(iso) {
  const d = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return null;
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

function num(v) {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}

function flag(v) {
  if (v === true || v === "true") return true;
  if (v === false || v === "false") return false;
  return null;
}

function markFor(marks, symbol) {
  if (!marks || marks[symbol] == null || marks[symbol] === "") return null;
  const n = Number(marks[symbol]);
  return Number.isFinite(n) ? n : null;
}

function cleanShares(n) {
  const r = Math.round(n * 1e8) / 1e8;
  return Math.abs(r) < 1e-8 ? 0 : r;
}

function round2(n) {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function round4(n) {
  return Math.round((n + Number.EPSILON) * 10000) / 10000;
}

function money(n) {
  const v = round2(Number(n) || 0);
  const sign = v < 0 ? "-" : "";
  return `${sign}$${Math.abs(v).toFixed(2)}`;
}

function fmtPx(n) {
  const v = round4(Number(n) || 0);
  return String(v);
}

function fmtShares(n) {
  return String(cleanShares(n));
}
