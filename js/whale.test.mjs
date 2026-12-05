import test from "node:test";
import assert from "node:assert/strict";
import {
  COMPONENTS,
  WINDOW_DAYS,
  MIN_OBS,
  percentileRank,
  bandFor,
  computeWhaleModel,
  evaluateHadiBuy,
  whaleConfluenceRead,
  whaleAssetId,
  renderWhalePanel,
  renderRegimeWhale,
  renderConfluencePanel,
  WAKE_THRESHOLD,
  CAPITULATION_THRESHOLD,
} from "./whale.js";

test("nominal weights sum to 1 and the window is multi-year", () => {
  const sum = COMPONENTS.reduce((s, c) => s + c.weight, 0);
  assert.ok(Math.abs(sum - 1) < 1e-9);
  assert.equal(WINDOW_DAYS, 1095);
  assert.ok(MIN_OBS >= 365);
});

test("midrank percentile is 0.5 on a flat series and near 1 at a unique high", () => {
  assert.equal(percentileRank([2, 2, 2, 2], 2), 0.5);
  const rising = [];
  for (let i = 1; i <= 100; i++) rising.push(i);
  const hi = percentileRank(rising, 100);
  assert.ok(hi > 0.99 && hi <= 1);
  const lo = percentileRank(rising, 1);
  assert.ok(lo > 0 && lo < 0.02);
});

test("bands follow the rounded score", () => {
  assert.equal(bandFor(0.594).id, "quiet");
  assert.equal(bandFor(0.595).id, "waking"); // rounds to 0.60
  assert.equal(bandFor(WAKE_THRESHOLD).label, "Whales waking");
  assert.equal(bandFor(0.894).id, "waking");
  assert.equal(bandFor(0.895).id, "capitulation");
  assert.equal(bandFor(CAPITULATION_THRESHOLD).label, "Historical capitulation zone");
});

function series(n, fn) {
  const dates = [];
  const values = [];
  const start = Date.UTC(2018, 0, 1);
  for (let i = 0; i < n; i++) {
    dates.push(new Date(start + i * 86400000).toISOString().slice(0, 10));
    values.push(fn(i, n));
  }
  return { dates, values };
}

function modelFrom(build, asset = "btc") {
  const n = 400;
  const dates = series(n, () => 0).dates;
  const seriesMap = {};
  for (const [key, fn] of Object.entries(build)) seriesMap[key] = series(n, fn).values;
  return computeWhaleModel({
    asset,
    dates,
    series: seriesMap,
    sources: {
      coinmetrics: { ok: true },
      blockchain: asset === "btc" ? { ok: true } : { ok: false, skipped: true },
    },
  });
}

test("a unique spike scores in the capitulation zone with high volume", () => {
  const calm = (i, n) => (i === n - 1 ? 50 : 1);
  const m = modelFrom({
    exchangeFlow: calm,
    avgSettlement: calm,
    spotVolume: calm,
    activeAddresses: calm,
    transferCount: calm,
  });
  assert.equal(m.available, true);
  assert.equal(m.band.id, "capitulation");
  assert.equal(m.score, 1);
  assert.equal(m.volume.high, true);
  assert.equal(m.capitulationBackdrop, true);
  assert.equal(m.components.length, 5);
  const w = m.components.reduce((s, c) => s + c.effectiveWeight, 0);
  assert.ok(Math.abs(w - 1) < 1e-9);
  assert.equal(m.history.at(-1).t, m.asOf);
});

test("a flat series stays quiet and does not raise the volume flag", () => {
  const flat = () => 10;
  const m = modelFrom({
    exchangeFlow: flat,
    avgSettlement: flat,
    spotVolume: flat,
    activeAddresses: flat,
    transferCount: flat,
  });
  assert.equal(m.available, true);
  assert.equal(m.score, 0.5);
  assert.equal(m.band.id, "quiet");
  assert.equal(m.volume.high, false);
  assert.equal(m.capitulationBackdrop, false);
});

test("ETH drops average settlement and renormalizes weights", () => {
  const calm = (i, n) => (i === n - 1 ? 5 : 1);
  const m = modelFrom(
    {
      exchangeFlow: calm,
      spotVolume: calm,
      activeAddresses: calm,
      transferCount: calm,
    },
    "eth"
  );
  assert.equal(m.available, true);
  assert.ok(m.components.every((c) => c.key !== "avgSettlement"));
  assert.ok(m.omitted.some((o) => o.key === "avgSettlement" && /Bitcoin-only/i.test(o.reason)));
  const flow = m.components.find((c) => c.key === "exchangeFlow");
  assert.ok(Math.abs(flow.effectiveWeight - 0.3 / 0.8) < 1e-9);
});

test("fewer than three inputs produces no score and no placeholder", () => {
  const m = modelFrom({ exchangeFlow: () => 1, spotVolume: () => 2 });
  assert.equal(m.available, false);
  assert.equal(m.score, undefined);
  const html = renderWhalePanel(m, { showHistory: true });
  assert.match(html, /No score is shown/);
  assert.doesNotMatch(html, /whale-dial/);
  assert.match(html, /nominal weight 30%/);
});

test("blockchain failure is labeled and not backfilled", () => {
  const calm = (i, n) => (i === n - 1 ? 4 : 1);
  const n = 400;
  const dates = series(n, () => 0).dates;
  const m = computeWhaleModel({
    asset: "btc",
    dates,
    series: {
      exchangeFlow: series(n, calm).values,
      spotVolume: series(n, calm).values,
      activeAddresses: series(n, calm).values,
      transferCount: series(n, calm).values,
      avgSettlement: series(n, () => null).values,
    },
    sources: { coinmetrics: { ok: true }, blockchain: { ok: false, error: "HTTP 503" } },
  });
  assert.equal(m.available, true);
  const dropped = m.omitted.find((o) => o.key === "avgSettlement");
  assert.match(dropped.reason, /HTTP 503/);
  assert.match(dropped.reason, /No substitute number/);
  const html = renderWhalePanel(m, { showHistory: false });
  assert.match(html, /Upgrade/);
  assert.doesNotMatch(html, /id="whaleChart"/);
});

test("history chart is present only when the tier asks for it", () => {
  const calm = (i, n) => (i === n - 1 ? 3 : 1);
  const m = modelFrom({
    exchangeFlow: calm,
    avgSettlement: calm,
    spotVolume: calm,
    activeAddresses: calm,
    transferCount: calm,
  });
  const pro = renderWhalePanel(m, { showHistory: true });
  assert.match(pro, /id="whaleChart"/);
  assert.match(pro, /How the SignalDesk Whale Activity Score is calculated/);
  assert.match(pro, /Benjamin Cowen's score/);
  assert.match(pro, /proprietary/);
  const free = renderWhalePanel(m, { showHistory: false });
  assert.doesNotMatch(free, /id="whaleChart"/);
});

test("a failed regime read does not print a number", () => {
  const html = renderRegimeWhale({ available: false, error: "CoinMetrics Community failed (HTTP 403)." });
  assert.match(html, /unavailable/);
  assert.match(html, /No number is shown/);
  assert.doesNotMatch(html, /rg-whale-score/);
});

test("Hadi's buy ignores the whale score", () => {
  const gates = {
    divergence: { available: true, primary: { kind: "regular", direction: "bullish", label: "Regular bullish" } },
    rsi: 28,
    fear: { state: "ok", value: 20, label: "Extreme Fear" },
    breakdown: [
      { name: "trend", vote: 0.4, note: "up" },
      { name: "rsi", vote: 0.8, note: "oversold" },
      { name: "obv", vote: 0.2, note: "up" },
    ],
  };
  const on = evaluateHadiBuy(gates);
  assert.equal(on.fired, true);
  assert.equal(on.status, "on");
  // A quiet whale score must not turn the buy off.
  const stillOn = evaluateHadiBuy({ ...gates, whaleScore: 0.1, whaleSupportive: false });
  assert.equal(stillOn.fired, true);
  // A capitulation-zone whale score must not turn the buy on if RSI is not oversold.
  const stillOff = evaluateHadiBuy({ ...gates, rsi: 55, whaleScore: 0.99 });
  assert.equal(stillOff.fired, false);
  assert.equal(stillOff.oversold, false);
  // One neutral indicator blocks the "every level" gate.
  const mixed = evaluateHadiBuy({
    ...gates,
    breakdown: [
      { name: "trend", vote: 0.4, note: "up" },
      { name: "macd", vote: 0.1, note: "flat" },
    ],
  });
  assert.equal(mixed.levelsAllBuy, false);
  assert.equal(mixed.fired, false);
});

test("hidden bullish divergence is not Hadi's gate", () => {
  const hadi = evaluateHadiBuy({
    divergence: { available: true, primary: { kind: "hidden", direction: "bullish", label: "Hidden bullish" } },
    rsi: 22,
    fear: { state: "ok", value: 10, label: "Extreme Fear" },
    breakdown: [{ name: "rsi", vote: 0.8, note: "oversold" }],
  });
  assert.equal(hadi.bullishDivergence, false);
  assert.equal(hadi.fired, false);
});

test("fear or divergence failure leaves the buy unconfirmed", () => {
  const hadi = evaluateHadiBuy({
    divergence: { available: false, reason: "Not enough price history" },
    rsi: 20,
    fear: { state: "error", message: "HTTP 502" },
    breakdown: [{ name: "rsi", vote: 0.9, note: "oversold" }],
  });
  assert.equal(hadi.status, "incomplete");
  assert.equal(hadi.fired, false);
  const html = renderConfluencePanel(hadi, { state: "unavailable", detail: "Whale score unavailable." });
  assert.match(html, /can't be confirmed/);
  assert.match(html, /HTTP 502/);
  assert.match(html, /does not turn Hadi's buy on or off|Hadi's four gates are unchanged/);
});

test("whale confluence is context and stays quiet below 0.60", () => {
  const quiet = whaleConfluenceRead({
    available: true,
    score: 0.42,
    band: { id: "quiet", label: "Quiet", tone: "quiet" },
    capitulationBackdrop: false,
  });
  assert.equal(quiet.supportive, false);
  const hot = whaleConfluenceRead({
    available: true,
    score: 0.93,
    band: { id: "capitulation", label: "Historical capitulation zone", tone: "hot" },
    capitulationBackdrop: true,
    volume: { high: true },
  });
  assert.equal(hot.supportive, true);
  assert.match(hot.detail, /does not|only context|still only context/i);
});

test("asset detection accepts the desk's crypto symbols", () => {
  assert.equal(whaleAssetId("BTCUSDT"), "btc");
  assert.equal(whaleAssetId("btc-usd"), "btc");
  assert.equal(whaleAssetId("ETHUSDT"), "eth");
  assert.equal(whaleAssetId("ETH-USD"), "eth");
  assert.equal(whaleAssetId("SOLUSDT"), null);
  assert.equal(whaleAssetId("AAPL"), null);
});
