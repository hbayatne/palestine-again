// scan.mjs
// Level-2 demo: run the strategy engine over REAL Robinhood candle data and
// print a scan verdict per symbol. Reads a get_equity_historicals result file
// (the {data:{results:[{symbol,bars:[...]}]}} shape the MCP tool returns) so the
// exact same engine that would run live can be shown on saved data.
//
//   node js/scan.mjs <historicals.json> [equity]
//
// Each result's bars use open_price/high_price/low_price/close_price/volume/
// begins_at; we map them to the engine's {time,open,high,low,close,volume}.
// Malformed files and broken bars print a reason and exit. They do not throw
// and they never place an order.

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { describeCandles } from "./candles.js";
import { evaluate } from "./strategy.js";
import { htfTrend } from "./mtf.js";

export function parseHistoricals(text) {
  if (text == null || (typeof text === "string" && text.trim() === "")) {
    return { ok: false, reason: "Market data is missing.", results: [] };
  }
  let raw = text;
  if (typeof text === "string") {
    try { raw = JSON.parse(text); }
    catch { return { ok: false, reason: "Market data is malformed: not valid JSON.", results: [] }; }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "Market data is malformed: expected an object.", results: [] };
  }
  const results = raw?.data?.results ?? raw?.results;
  if (!Array.isArray(results)) {
    return { ok: false, reason: "Market data is malformed: missing results array.", results: [] };
  }
  return { ok: true, results };
}

export function barsToCandles(bars) {
  if (!Array.isArray(bars)) {
    return { ok: false, reason: "Market data is malformed: bars are missing.", candles: [] };
  }
  const candles = [];
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    if (!b || typeof b !== "object") {
      return { ok: false, reason: `Market data is malformed: bar ${i} is missing.`, candles: [] };
    }
    if (b.interpolated) continue;
    const described = describeCandles([{
      time: b.begins_at ?? b.time,
      open: b.open_price ?? b.open,
      high: b.high_price ?? b.high,
      low: b.low_price ?? b.low,
      close: b.close_price ?? b.close,
      volume: b.volume,
    }]);
    if (!described.ok) {
      return { ok: false, reason: `Market data is malformed: bar ${i} has a bad OHLC.`, candles: [] };
    }
    candles.push(described.candles[0]);
  }
  return { ok: true, candles };
}

export function scanSymbols(results, equity) {
  const book = Number(equity);
  const rows = [];
  for (const r of results || []) {
    const symbol = r && typeof r.symbol === "string" && r.symbol.trim() ? r.symbol.trim() : "";
    if (!symbol) {
      rows.push({ symbol: "?", action: "NO_TRADE", reason: "Market data is malformed: symbol is missing." });
      continue;
    }
    if (!Number.isFinite(book) || book <= 0) {
      rows.push({ symbol, action: "NO_TRADE", reason: "Equity is missing or not a positive number." });
      continue;
    }
    const converted = barsToCandles(r.bars);
    if (!converted.ok) {
      rows.push({ symbol, action: "NO_TRADE", reason: converted.reason });
      continue;
    }
    if (converted.candles.length < 60) {
      rows.push({
        symbol,
        action: "NO_TRADE",
        reason: `only ${converted.candles.length} bars, need 60+`,
        close: converted.candles.at(-1)?.close ?? null,
      });
      continue;
    }
    let sig;
    try { sig = evaluate(converted.candles, book); }
    catch (err) {
      rows.push({ symbol, action: "NO_TRADE", reason: `Market data is malformed: ${err?.message || err}` });
      continue;
    }
    const last = converted.candles[converted.candles.length - 1].close;
    let trend = "range";
    try { trend = htfTrend(converted.candles); } catch { trend = "range"; }
    rows.push({
      symbol,
      close: last,
      trend,
      action: sig.action,
      reason: sig.reason,
      confidence: sig.confidence,
      riskReward: sig.riskReward,
      plan: sig.plan,
    });
  }
  return rows;
}

export function formatScan(rows, equity) {
  const lines = [`=== Strategy scan (equity $${equity}) — ${rows.length} symbols ===`, ""];
  for (const row of rows) {
    const sym = String(row.symbol || "?").padEnd(6);
    if (row.action === "NO_TRADE" && row.close == null) {
      lines.push(`${sym} — ${row.reason}`);
      continue;
    }
    const px = Number.isFinite(row.close) ? `$${row.close.toFixed(2).padStart(8)}` : "        ?";
    const head = `${sym} ${px}  trend:${String(row.trend || "").padEnd(6)}`;
    if (row.action === "NO_TRADE") {
      lines.push(`${head}  →  NO TRADE`);
      lines.push(`        ${row.reason}`);
    } else {
      lines.push(`${head}  →  ${row.action}  (conf ${row.confidence}, R:R ${row.riskReward})`);
      lines.push(`        ${row.plan}`);
    }
  }
  return lines.join("\n");
}

export function scanText(text, equity) {
  const parsed = parseHistoricals(text);
  if (!parsed.ok) return { ok: false, reason: parsed.reason, rows: [] };
  return { ok: true, rows: scanSymbols(parsed.results, equity) };
}

function main() {
  const file = process.argv[2];
  const equity = Number(process.argv[3] || 1000);
  if (!file) {
    console.error("usage: node js/scan.mjs <historicals.json> [equity]");
    process.exit(1);
  }
  if (!Number.isFinite(equity) || equity <= 0) {
    console.error("Equity must be a positive number.");
    process.exit(1);
  }
  let text;
  try { text = readFileSync(file, "utf8"); }
  catch (err) {
    console.error(`Market data is missing: cannot read ${file} (${err.code || err.message}).`);
    process.exit(1);
  }
  const scanned = scanText(text, equity);
  if (!scanned.ok) {
    console.error(scanned.reason);
    process.exit(1);
  }
  console.log("");
  console.log(formatScan(scanned.rows, equity));
  console.log("");
}

const invoked = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invoked) main();
