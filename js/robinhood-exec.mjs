// robinhood-exec.mjs
// The ONLY place the engine is allowed to translate an approved decision into a
// real Robinhood order. It is deliberately paranoid.
//
//   DEFAULT: fill the in-memory paper broker. The injected placeEquityOrder
//   function is not called. `live` must be the boolean true to even consider a
//   live order. The string "true", 1, "yes", and "false" all stay on paper.
//   Setting ALLOW_LIVE_TRADING does not change that.
//
//   LIVE order path: throws unless live === true AND the process environment
//   is exactly ALLOW_LIVE_TRADING=I_UNDERSTAND. Any other value, including
//   unset, refuses before a broker function can run. Behind that latch the
//   original gates still apply:
//     - a BUY must arrive already approved (action.approved === true);
//     - shorting is refused (cash-only account);
//     - a missing broker function or account number refuses rather than guessing.
//
// The broker itself is injected (`placeEquityOrder`), so this module never
// imports or hard-codes any MCP tool and never reads credentials. Nothing here
// places a real order on its own.

import { randomUUID } from "node:crypto";
import { createPaperBroker, isPaperBroker } from "./paper-broker.mjs";

export const LIVE_TRADING_ENV = "ALLOW_LIVE_TRADING";
export const LIVE_TRADING_PHRASE = "I_UNDERSTAND";

// True only when the environment carries the exact arming phrase.
// Anything else — unset, "true", "1", "yes", a different case, surrounding
// whitespace — is locked.
export function liveTradingArmed(env = process.env) {
  return env?.[LIVE_TRADING_ENV] === LIVE_TRADING_PHRASE;
}

// The live path is opt-in with a real boolean. Config files and env strings
// often carry "true" / "false"; those must not leave paper mode.
export function liveRequested(live) {
  return live === true;
}

export function createRobinhoodExecutor(opts = {}) {
  const {
    placeEquityOrder,            // async ({account_number, symbol, side, ...}) => order
                                 // LIVE hook only. Never called unless armed.
    accountNumber = null,        // required when live
    live = false,                // DEFAULT OFF — paper broker unless explicitly armed
    entryType = "limit",         // buys rest as a limit at the signal entry
    exitType = "market",         // exits/scale-outs close at market
    timeInForce = "gtc",
    marketHours = "regular_hours",
    log = () => {},
    audit = null,                // optional decision-log to record every send/withhold
    paper: paperOpt,
  } = opts;

  // Default venue is always an in-memory book. A custom book is accepted only
  // when this module created it. The injected live hook, or any unmarked
  // wrapper around it, is ignored.
  const paper = isPaperBroker(paperOpt) && paperOpt.placeEquityOrder !== placeEquityOrder
    ? paperOpt
    : createPaperBroker(opts.paperOptions);
  const wantLive = liveRequested(live);

  const record = (rec) => { try { audit?.append?.({ source: "robinhood-exec", ...rec }); } catch {} };

  async function execute(action) {
    // Locked live attempts throw before any order is built or paper-filled.
    if (wantLive && !liveTradingArmed()) {
      const err = lockedError(action);
      record({ kind: "REFUSED_LIVE_LOCKED", live: false, symbol: action?.symbol, type: action?.type });
      throw err;
    }

    const built = safeBuild(action, { accountNumber, entryType, exitType, timeInForce, marketHours });
    if (!built.ok) {
      record({ kind: "REFUSED_BAD_ORDER", live: wantLive, reason: built.reason, symbol: action?.symbol, type: action?.type });
      if (wantLive) return { placed: false, blocked: built.reason };
      return { placed: false, paper: true, dryRun: true, blocked: built.reason };
    }
    const mapped = built.order;

    // Default venue. The injected live hook is not in this branch, and a
    // truthy non-boolean `live` ("true", 1, "yes") stays here on purpose.
    if (!wantLive) {
      return fillPaper(action, mapped);
    }

    // ---- Live order path. The arming phrase was checked above. ----

    // A buy must be approved. Defense-in-depth with the loop's gate.
    if (isBuy(action) && action.approved !== true) {
      log(`REFUSED unapproved buy ${action.symbol} — no order sent`);
      record({ kind: "REFUSED_UNAPPROVED", live: true, ...flat(action, mapped) });
      return { placed: false, blocked: "unapproved-buy" };
    }

    // No shorting in a cash account.
    if (action.type === "ENTER" && action.side === "SHORT") {
      log(`REFUSED short entry ${action.symbol} — cash account cannot short`);
      record({ kind: "REFUSED_SHORT", live: true, ...flat(action, mapped) });
      return { placed: false, blocked: "short-not-allowed" };
    }

    if (typeof placeEquityOrder !== "function")
      return { placed: false, blocked: "no-broker-wired" };
    if (!accountNumber)
      return { placed: false, blocked: "no-account-number" };

    // Armed, approved, non-short: the only line that reaches the injected broker.
    // callLive re-checks the latch so a later edit cannot skip it.
    const res = await callLive(mapped);
    log(`SENT ${describe(mapped)} (ref ${mapped.ref_id})`);
    record({ kind: "SENT", live: true, ref_id: mapped.ref_id, ...flat(action, mapped) });
    return { placed: true, order: mapped, result: res };
  }

  async function callLive(mapped) {
    if (!wantLive || !liveTradingArmed()) throw lockedError({ symbol: mapped?.symbol });
    return placeEquityOrder(mapped);
  }

  async function fillPaper(action, mapped) {
    // Cash account: do not simulate an opening short, and do not touch the
    // live hook while refusing it.
    if (action?.type === "ENTER" && action?.side === "SHORT") {
      log(`REFUSED short entry ${action?.symbol} — paper book is long-only`);
      record({ kind: "REFUSED_SHORT", live: false, paper: true, ...flat(action, mapped) });
      return { placed: false, paper: true, dryRun: true, blocked: "short-not-allowed", wouldSend: mapped };
    }

    const paperOrder = { ...mapped };
    const px = mapped.limit_price ?? action?.price ?? action?.entry;
    if (px != null && px !== "") paperOrder.fill_price = String(px);
    if (action?.filled_quantity != null) paperOrder.filled_quantity = action.filled_quantity;
    if (action?.fee != null) paperOrder.fee = action.fee;
    if (action?.fee_pct != null) paperOrder.fee_pct = action.fee_pct;

    const fill = await paper.placeEquityOrder(paperOrder);
    if (!fill || fill.state !== "filled") {
      const reason = fill?.reason || "paper-rejected";
      log(`[paper] rejected ${describe(mapped)} (${reason})`);
      record({ kind: "PAPER_REJECTED", live: false, paper: true, reason, ...flat(action, mapped) });
      return { placed: false, paper: true, dryRun: true, blocked: reason, wouldSend: mapped };
    }

    const price = Number(fill.fill_price);
    log(`[paper] filled ${describe(mapped)} @ ${fill.fill_price}`);
    record({
      kind: "PAPER_FILL",
      live: false,
      paper: true,
      symbol: action.symbol,
      type: action.type,
      side: action.side,
      shares: Number(fill.quantity),
      filled_quantity: fill.filled_quantity,
      fee: fill.fee,
      price,
      entry: action.type === "ENTER" ? price : action.entry,
      order_side: mapped.side,
      order_type: mapped.type,
      pnl: fill.realizedPnl,
      approved: action.approved === true,
      placed: false,
    });
    return { placed: false, paper: true, dryRun: true, wouldSend: mapped, fill };
  }

  return { execute, live: wantLive, accountNumber, paper };
}

function lockedError(action) {
  const err = new Error(
    `Refusing to place a live order for ${action?.symbol || "?"}: ` +
    `${LIVE_TRADING_ENV} must be exactly ${LIVE_TRADING_PHRASE}. ` +
    `placeEquityOrder was not called.`
  );
  err.code = "LIVE_TRADING_LOCKED";
  err.name = "LiveTradingLockedError";
  return err;
}

function safeBuild(action, cfg) {
  if (!action || typeof action !== "object") return { ok: false, reason: "bad-action" };
  if (action.type !== "ENTER" && action.type !== "EXIT" && action.type !== "SCALE_OUT") {
    return { ok: false, reason: "bad-action" };
  }
  let order;
  try { order = buildOrder(action, cfg); }
  catch { return { ok: false, reason: "bad-action" }; }
  const qty = Number(order.quantity);
  if (!order.symbol || !String(order.symbol).trim()) return { ok: false, reason: "missing-symbol" };
  if (!Number.isFinite(qty) || qty <= 0) return { ok: false, reason: "bad-quantity" };
  if (order.side !== "buy" && order.side !== "sell") return { ok: false, reason: "bad-side" };
  if (order.type === "limit") {
    const px = Number(order.limit_price);
    if (!Number.isFinite(px) || px <= 0) return { ok: false, reason: "bad-price" };
  }
  return { ok: true, order };
}

function isBuy(action) {
  // A buy = opening a long. Exits and scale-outs are sells (risk-reducing).
  return action.type === "ENTER" && action.side === "LONG";
}

// Translate an engine action into Robinhood place_equity_order params.
export function buildOrder(action, cfg = {}) {
  const { accountNumber, entryType = "limit", exitType = "market",
    timeInForce = "gtc", marketHours = "regular_hours" } = cfg;
  const base = {
    account_number: accountNumber,
    symbol: action.symbol,
    quantity: String(action.shares),
    time_in_force: timeInForce,
    market_hours: marketHours,
    ref_id: action.ref_id || randomUUID(),
  };
  if (action.type === "ENTER") {
    const buy = action.side === "LONG";
    return {
      ...base,
      side: buy ? "buy" : "sell",       // SHORT is refused before this runs
      type: entryType,
      ...(entryType === "limit" ? { limit_price: String(action.entry) } : {}),
    };
  }
  // EXIT / SCALE_OUT — close or trim a long: sell.
  return {
    ...base,
    side: "sell",
    quantity: String(action.shares),
    type: exitType,
    ...(exitType === "limit" ? { limit_price: String(action.price ?? action.target ?? action.stop) } : {}),
  };
}

function describe(o) {
  return `${o.side} ${o.quantity} ${o.symbol} ${o.type}${o.limit_price ? ` @ ${o.limit_price}` : ""}`;
}
function flat(action, mapped) {
  return { symbol: action?.symbol, type: action?.type, side: action?.side,
    shares: action?.shares, approved: action?.approved === true,
    order_side: mapped.side, order_type: mapped.type };
}
