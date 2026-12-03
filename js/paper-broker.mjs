// paper-broker.mjs
// In-memory paper broker. This is the default venue: it fills orders against a
// fake cash balance and a long-only position book that live entirely in this
// process. It does not open a socket, read credentials, or call any broker.
//
// placeEquityOrder here is a local function with the same shape as a broker
// adapter. It is NOT the injected live hook and it never forwards to one.

const DEFAULT_CASH = 100_000;
const PAPER_BROKER = Symbol.for("signaldesk.paperBroker");

// True only for brokers this module created. An unmarked object — including a
// live client handed in by accident — is not a paper venue.
export function isPaperBroker(broker) {
  return !!broker && broker[PAPER_BROKER] === true && typeof broker.placeEquityOrder === "function";
}

export function createPaperBroker(opts = {}) {
  const startingCash = finite(opts.startingCash, DEFAULT_CASH);
  // Fee rate on filled notional. Default 0 so a book with no fee config matches
  // the cash a caller can compute by hand. Pass feePct (0.001 = 10 bps) or a
  // per-order `fee` / `fee_pct`. Fees are added to cost basis on buys and
  // subtracted from proceeds on sells.
  const feePct = finite(opts.feePct, 0);
  if (feePct < 0) throw new TypeError("paper broker feePct must be >= 0");
  let cash = startingCash;
  /** @type {Map<string, {symbol: string, shares: number, avgPrice: number}>} */
  const positions = new Map();
  const fills = [];
  let seq = 0;

  function snapshot() {
    const open = [...positions.values()].map((p) => ({
      symbol: p.symbol,
      shares: p.shares,
      avgPrice: p.avgPrice,
    }));
    const realizedPnl = round2(fills.reduce((s, f) => s + (f.realizedPnl || 0), 0));
    return {
      startingCash,
      cash: round2(cash),
      positions: open,
      fills: fills.map((f) => ({ ...f })),
      realizedPnl,
    };
  }

  // Broker-shaped local fill. `order` is the mapped equity order plus an
  // optional fill_price (market orders have no limit_price). Rejects instead
  // of throwing so a paper problem cannot be mistaken for a live send.
  async function placeEquityOrder(order) {
    if (!order || typeof order !== "object") return reject("bad-order");
    const symbol = String(order.symbol || "").trim().toUpperCase();
    const side = String(order.side || "").toLowerCase();
    const requested = Number(order.quantity);
    const px = resolvePrice(order);
    if (!symbol) return reject("missing-symbol");
    if (side !== "buy" && side !== "sell") return reject("bad-side");
    if (!Number.isFinite(requested) || requested <= 0) return reject("bad-quantity");
    if (!Number.isFinite(px) || px <= 0) return reject("no-price");

    const sized = filledQty(order, requested);
    if (sized.error) return reject(sized.error, { symbol, requested, filled: sized.filled });
    const qty = sized.qty;

    const fee = feeFor(order, px, qty, feePct);
    if (!Number.isFinite(fee) || fee < 0) return reject("bad-fee");

    const pos = positions.get(symbol) || { symbol, shares: 0, avgPrice: 0 };

    if (side === "sell") {
      if (pos.shares + 1e-8 < qty) {
        return reject("short-not-allowed", { symbol, have: pos.shares, want: qty });
      }
      const proceeds = px * qty - fee;
      const realized = proceeds - pos.avgPrice * qty;
      pos.shares = cleanShares(pos.shares - qty);
      cash += proceeds;
      if (pos.shares <= 0) positions.delete(symbol);
      else positions.set(symbol, pos);
      return recordFill({ order, symbol, side, qty, px, fee, realized });
    }

    const cost = px * qty + fee;
    if (cash + 1e-8 < cost) return reject("insufficient-cash", { cash: round2(cash), cost: round2(cost), fee: round2(fee) });
    const newShares = pos.shares + qty;
    pos.avgPrice = newShares > 0 ? ((pos.avgPrice * pos.shares) + cost) / newShares : px;
    pos.shares = cleanShares(newShares);
    cash -= cost;
    positions.set(symbol, pos);
    return recordFill({ order, symbol, side, qty, px, fee, realized: 0 });
  }

  function recordFill({ order, symbol, side, qty, px, fee, realized }) {
    seq += 1;
    const fill = {
      id: order.ref_id || `paper-${seq}`,
      state: "filled",
      paper: true,
      symbol,
      side,
      quantity: String(qty),
      filled_quantity: String(qty),
      fill_price: String(px),
      fee: round2(fee),
      realizedPnl: round2(realized),
      ref_id: order.ref_id || null,
    };
    fills.push(fill);
    return { ...fill };
  }

  const broker = { placeEquityOrder, snapshot };
  broker[PAPER_BROKER] = true;
  return broker;
}

// Partial fills: `filled_quantity` is the amount that actually traded.
// Absent means the whole order filled. Zero is a no-trade, not a position.
function filledQty(order, requested) {
  if (order.filled_quantity == null || order.filled_quantity === "") return { qty: requested };
  const filled = Number(order.filled_quantity);
  if (!Number.isFinite(filled) || filled < 0) return { error: "bad-quantity", filled };
  if (filled === 0) return { error: "zero-fill", filled };
  if (filled > requested + 1e-8) return { error: "fill-exceeds-order", filled };
  return { qty: filled, filled };
}

function feeFor(order, px, qty, feePct) {
  if (order.fee != null && order.fee !== "") return Number(order.fee);
  const pct = order.fee_pct != null && order.fee_pct !== "" ? Number(order.fee_pct) : feePct;
  if (!Number.isFinite(pct)) return NaN;
  return px * qty * pct;
}

function resolvePrice(order) {
  for (const key of ["fill_price", "limit_price", "price"]) {
    if (order[key] == null || order[key] === "") continue;
    const n = Number(order[key]);
    if (Number.isFinite(n)) return n;
  }
  return NaN;
}

function reject(reason, extra = {}) {
  return { state: "rejected", paper: true, reason, ...extra };
}

function finite(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function cleanShares(n) {
  const r = Math.round(n * 1e8) / 1e8;
  return Math.abs(r) < 1e-8 ? 0 : r;
}

function round2(n) {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}
