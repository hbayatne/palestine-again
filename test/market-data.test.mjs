// Missing and malformed market data must fail closed: a reason, no throw, no trade.
import { test } from "node:test";
import assert from "node:assert/strict";
import { describeCandles } from "../js/candles.js";
import { evaluateMTF } from "../js/mtf.js";
import { parseHistoricals, barsToCandles, scanText } from "../js/scan.mjs";

const bar = (close) => ({ time: 0, open: close, high: close, low: close, close, volume: 1 });

test("describeCandles accepts numeric strings and rejects a broken bar", () => {
  const ok = describeCandles([{ time: 1, open: "10", high: "11", low: "9", close: "10", volume: "5" }]);
  assert.equal(ok.ok, true);
  assert.equal(ok.candles[0].close, 10);
  assert.equal(ok.candles[0].volume, 5);
  const bad = describeCandles([bar(10), null]);
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /malformed/);
  assert.equal(describeCandles(null).ok, false);
});

test("evaluateMTF rejects a missing entry book and a malformed daily book", () => {
  const missing = evaluateMTF(null, 10000);
  assert.equal(missing.action, "NO_TRADE");
  assert.match(missing.reason, /missing/i);

  const entry = Array.from({ length: 5 }, (_, i) => bar(10 + i));
  const daily = [bar(10), { open: 1, high: 1, low: 1, close: 0, volume: 1 }];
  const badDaily = evaluateMTF({ entry, daily, weekly: null }, 10000);
  assert.equal(badDaily.action, "NO_TRADE");
  assert.match(badDaily.reason, /Daily timeframe/);
});

test("scan parsing fails cleanly on missing JSON, missing results, and a bad bar", () => {
  assert.match(parseHistoricals("").reason, /missing/i);
  assert.match(parseHistoricals("{").reason, /malformed/i);
  assert.match(parseHistoricals("{}").reason, /missing results/i);

  const badBar = barsToCandles([{ open_price: "1", high_price: "1", low_price: "1", close_price: "nope", volume: 1 }]);
  assert.equal(badBar.ok, false);

  const text = JSON.stringify({
    data: { results: [
      { symbol: "AAA", bars: [{ open_price: "1", high_price: "2", low_price: "1", close_price: null, volume: 1 }] },
      { bars: [] },
    ] },
  });
  const scanned = scanText(text, 1000);
  assert.equal(scanned.ok, true);
  assert.equal(scanned.rows[0].action, "NO_TRADE");
  assert.match(scanned.rows[0].reason, /malformed/);
  assert.equal(scanned.rows[1].symbol, "?");
});

test("a historicals file with too few good bars is a no-trade, not a crash", () => {
  const bars = Array.from({ length: 3 }, (_, i) => ({
    begins_at: `2026-01-0${i + 1}`, open_price: "10", high_price: "11", low_price: "9", close_price: "10", volume: 100,
  }));
  const scanned = scanText(JSON.stringify({ data: { results: [{ symbol: "zzz", bars }] } }), 1000);
  assert.equal(scanned.rows[0].symbol, "zzz");
  assert.match(scanned.rows[0].reason, /need 60/);
});
