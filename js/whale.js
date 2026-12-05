// whale.js — SignalDesk Whale Activity Score.
//
// This is our own score. It is not Benjamin Cowen's proprietary whale-activity
// score and it does not claim his weights. His public description (Dec 2026)
// mixes USD-banded whale transactions (counts over $100k and over $1M, the
// share of $1M+ among $100k+, average size inside each band) with exchange
// activity and holder activity. Those banded counts are not on any keyless
// API this static page can call:
//
//   • CoinMetrics Community (no key, CORS *) serves exchange flows, reported
//     spot volume, active addresses and transfer counts for BTC and ETH.
//     Mean transfer value and size-banded series return 403 without a paid key.
//   • blockchain.com charts (no key, CORS via ?cors=true) serve BTC estimated
//     USD settlement volume and transaction counts, which we divide to proxy
//     average settlement size. The charts are Bitcoin-only.
//   • Blockchair allows CORS but the free tier is a 24h snapshot; filtered
//     history is key-gated and the IP quota returns HTTP 430. Not used.
//   • mempool.space has no multi-year USD-band aggregates. Not used.
//
// Every input is converted to a midrank percentile over a trailing 3-year
// window, then combined as a weighted average. Weights are constants below
// and are printed in the UI. Missing inputs are dropped and the rest are
// renormalized. Nothing here is filled with a placeholder number.

export const WINDOW_DAYS = 1095; // trailing 3 years
export const MIN_OBS = 365; // don't score an input on a short sample
export const MIN_COMPONENTS = 3;
export const WAKE_THRESHOLD = 0.6;
export const CAPITULATION_THRESHOLD = 0.9;
export const VOLUME_HIGH = 0.8;
export const RSI_OVERSOLD = 30;
export const FEAR_ELEVATED_MAX = 44; // Alternative.me "Fear" and "Extreme Fear"
export const LEVEL_BUY = 0.15; // same bullish cutoff the signal breakdown uses
export const CACHE_VERSION = 1;

export const COMPONENTS = [
  {
    key: "exchangeFlow",
    label: "Exchange flow",
    weight: 0.3,
    format: "usd",
    source: "CoinMetrics Community · FlowInExUSD + FlowOutExUSD",
    about:
      "Gross USD that moved onto or off exchanges that day. Proxy for exchange activity. Not a count of transfers over $100k.",
  },
  {
    key: "avgSettlement",
    label: "Average settlement size",
    weight: 0.2,
    format: "usd",
    btcOnly: true,
    source: "blockchain.com charts · estimated-transaction-volume-usd ÷ n-transactions",
    about:
      "Mean USD per on-chain transaction, across every size. Proxy for whether transfers are larger than usual. Not the average size of transactions over $100k or over $1M.",
  },
  {
    key: "spotVolume",
    label: "Spot volume",
    weight: 0.2,
    format: "usd",
    source: "CoinMetrics Community · volume_reported_spot_usd_1d",
    about: "Reported exchange spot volume. This same series drives the volume-capitulation flag.",
  },
  {
    key: "activeAddresses",
    label: "Active addresses",
    weight: 0.15,
    format: "count",
    source: "CoinMetrics Community · AdrActCnt",
    about: "Distinct addresses active that day. Proxy for holder and participation activity.",
  },
  {
    key: "transferCount",
    label: "Transfer count",
    weight: 0.15,
    format: "count",
    source: "CoinMetrics Community · TxTfrCnt",
    about:
      "Count of value transfers of every size. Proxy for transaction activity. Not the count of transactions over $100k or $1M.",
  },
];

const WEIGHT = Object.fromEntries(COMPONENTS.map((c) => [c.key, c.weight]));
const BY_KEY = Object.fromEntries(COMPONENTS.map((c) => [c.key, c]));
const ASSET_LABEL = { btc: "Bitcoin", eth: "Ethereum" };

const CM_BASE = "https://community-api.coinmetrics.io/v4/timeseries/asset-metrics";
const CM_METRICS = "TxTfrCnt,AdrActCnt,FlowInExUSD,FlowOutExUSD,volume_reported_spot_usd_1d";
const BC_BASE = "https://api.blockchain.info/charts";
const CACHE_KEY = "signaldesk_whale_v1";
const CACHE_TTL = 6 * 60 * 60 * 1000;

export function whaleAssetId(symbol) {
  const s = String(symbol || "").toUpperCase().replace(/\s+/g, "");
  if (s === "BTC" || s === "BTC-USD" || s === "XBTUSD" || /^BTC(USDT|USDC|BUSD|USD)$/.test(s)) return "btc";
  if (s === "ETH" || s === "ETH-USD" || /^ETH(USDT|USDC|BUSD|USD)$/.test(s)) return "eth";
  return null;
}

export function percentileRank(values, current) {
  if (current == null || !Number.isFinite(current)) return null;
  let below = 0;
  let equal = 0;
  let n = 0;
  for (const v of values) {
    if (v == null || !Number.isFinite(v)) continue;
    n += 1;
    if (v < current) below += 1;
    else if (v === current) equal += 1;
  }
  if (!n) return null;
  // Midrank: a flat series lands near 0.5 instead of a fake extreme.
  return (below + 0.5 * equal) / n;
}

export function bandFor(score) {
  const shown = round2(score);
  if (shown == null) return null;
  if (shown >= CAPITULATION_THRESHOLD) {
    return { id: "capitulation", label: "Historical capitulation zone", tone: "hot", shown };
  }
  if (shown >= WAKE_THRESHOLD) {
    return { id: "waking", label: "Whales waking", tone: "warm", shown };
  }
  return { id: "quiet", label: "Quiet", tone: "quiet", shown };
}

function round2(n) {
  if (n == null || !Number.isFinite(n)) return null;
  return Math.round(n * 100) / 100;
}

function num(v) {
  if (v == null || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function windowValues(arr, index) {
  if (!arr) return [];
  const start = Math.max(0, index - WINDOW_DAYS + 1);
  const out = [];
  for (let i = start; i <= index; i++) {
    const v = arr[i];
    if (v != null && Number.isFinite(v)) out.push(v);
  }
  return out;
}

function scoreAt(series, index) {
  const parts = [];
  for (const comp of COMPONENTS) {
    const arr = series[comp.key];
    if (!arr) continue;
    const cur = arr[index];
    if (cur == null || !Number.isFinite(cur)) continue;
    const window = windowValues(arr, index);
    if (window.length < MIN_OBS) continue;
    const p = percentileRank(window, cur);
    if (p == null) continue;
    parts.push({
      key: comp.key,
      value: cur,
      percentile: p,
      weight: comp.weight,
      windowN: window.length,
    });
  }
  if (parts.length < MIN_COMPONENTS) return null;
  const wsum = parts.reduce((s, p) => s + p.weight, 0);
  const score = parts.reduce((s, p) => s + (p.weight * p.percentile), 0) / wsum;
  return { score, parts, wsum };
}

function mean(values) {
  if (!values.length) return null;
  let s = 0;
  for (const v of values) s += v;
  return s / values.length;
}

export function computeWhaleModel(raw) {
  const asset = raw && raw.asset;
  const dates = (raw && raw.dates) || [];
  const series = (raw && raw.series) || {};
  const sources = (raw && raw.sources) || {};
  const base = {
    asset,
    assetLabel: ASSET_LABEL[asset] || asset || "Crypto",
    fetchedAt: raw && raw.fetchedAt ? raw.fetchedAt : Date.now(),
    sources,
    cacheVersion: CACHE_VERSION,
  };
  if (!dates.length) {
    return {
      ...base,
      available: false,
      error: sourceFailure(sources) || "No daily history came back, so there is no whale score.",
    };
  }

  let latest = null;
  const history = [];
  for (let i = 0; i < dates.length; i++) {
    const point = scoreAt(series, i);
    if (!point) continue;
    history.push({ t: dates[i], s: point.score });
    latest = { index: i, ...point };
  }
  if (!latest) {
    return {
      ...base,
      available: false,
      error:
        "Not enough daily history to score. Each input needs at least " +
        MIN_OBS +
        " readings inside a " +
        WINDOW_DAYS +
        "-day window, and at least " +
        MIN_COMPONENTS +
        " inputs have to clear that bar. No score is shown.",
    };
  }

  const band = bandFor(latest.score);
  const components = latest.parts.map((p) => {
    const meta = BY_KEY[p.key];
    return {
      key: p.key,
      label: meta.label,
      about: meta.about,
      source: meta.source,
      format: meta.format,
      value: p.value,
      percentile: p.percentile,
      percentileShown: round2(p.percentile),
      weight: p.weight,
      effectiveWeight: p.weight / latest.wsum,
      windowN: p.windowN,
    };
  });

  const present = new Set(components.map((c) => c.key));
  const omitted = [];
  for (const comp of COMPONENTS) {
    if (present.has(comp.key)) continue;
    omitted.push({ key: comp.key, label: comp.label, reason: omitReason(comp, asset, series, sources) });
  }

  const spot = components.find((c) => c.key === "spotVolume");
  let volume;
  if (!spot) {
    volume = {
      available: false,
      reason: "Spot volume did not clear the history bar, so the volume flag is not evaluated.",
    };
  } else {
    const w = windowValues(series.spotVolume, latest.index);
    const avg = mean(w);
    const ratio = avg ? spot.value / avg : null;
    volume = {
      available: true,
      value: spot.value,
      mean: avg,
      ratio,
      percentile: spot.percentile,
      percentileShown: spot.percentileShown,
      high: spot.percentileShown >= VOLUME_HIGH,
      windowN: spot.windowN,
    };
  }

  const capitulationBackdrop = band.id === "capitulation" && volume.available && volume.high;

  return {
    ...base,
    available: true,
    stale: !!(raw && raw.stale),
    staleReason: (raw && raw.staleReason) || null,
    score: band.shown,
    scoreRaw: latest.score,
    band,
    asOf: dates[latest.index],
    components,
    omitted,
    volume,
    capitulationBackdrop,
    history,
  };
}

function omitReason(comp, asset, series, sources) {
  if (comp.key === "avgSettlement") {
    if (asset !== "btc") {
      return "Omitted for " + (ASSET_LABEL[asset] || asset) + ". blockchain.com's estimated-volume chart is Bitcoin-only, and CoinMetrics Community does not serve mean transfer value without a paid key. The other weights are renormalized.";
    }
    const bc = sources.blockchain;
    if (bc && bc.ok === false) {
      return "blockchain.com did not respond (" + (bc.error || "request failed") + "). This input was dropped and the other weights were renormalized. No substitute number was used.";
    }
    return "Not enough overlapping daily volume and transaction-count readings to divide into an average size. Dropped, and the other weights were renormalized.";
  }
  if (!series[comp.key]) {
    return "The source did not return this series. Dropped, and the other weights were renormalized.";
  }
  return "Fewer than " + MIN_OBS + " daily readings in the trailing window. Dropped, and the other weights were renormalized.";
}

function sourceFailure(sources) {
  const cm = sources.coinmetrics;
  if (cm && cm.ok === false) return cm.error;
  return "";
}

// ----- Hadi's buy vs the whale input -----
// Hadi's buy is bullish regular RSI divergence, RSI at or under 30, elevated
// fear (Fear & Greed ≤ 44), and every indicator level voting buy (vote > 0.15).
// The whale score is not an argument. Callers must not fold it in.

const VOTER_LABELS = {
  trend: "Moving-average trend",
  macd: "MACD",
  rsi: "RSI",
  stoch: "Stochastic",
  bollinger: "Bollinger Bands",
  emaCross: "EMA cross",
  obv: "On-balance volume",
};

export function evaluateHadiBuy({ divergence, rsi, fear, breakdown } = {}) {
  const divState = !divergence
    ? "loading"
    : divergence.state === "loading"
      ? "loading"
      : divergence.available === false
        ? "unavailable"
        : "ok";
  const primary = divState === "ok" ? divergence.primary || null : null;
  const bullishDivergence = !!(primary && primary.kind === "regular" && primary.direction === "bullish");

  const fearState = !fear ? "loading" : fear.state || "loading";
  const fearValue = fearState === "ok" ? num(fear.value) : null;
  const elevatedFear = fearValue != null && fearValue <= FEAR_ELEVATED_MAX;

  const levels = (Array.isArray(breakdown) ? breakdown : []).map((b) => ({
    name: b.name,
    label: VOTER_LABELS[b.name] || b.name,
    vote: b.vote,
    note: b.note || "",
    buy: b.vote > LEVEL_BUY,
  }));
  const levelsAllBuy = levels.length > 0 && levels.every((l) => l.buy);
  const oversold = rsi != null && Number.isFinite(rsi) && rsi <= RSI_OVERSOLD;

  const pending = divState === "loading" || fearState === "loading";
  const broken = divState === "unavailable" || fearState === "error" || fearState === "hidden" || !levels.length;
  const fired = !pending && !broken && bullishDivergence && oversold && elevatedFear && levelsAllBuy;
  let status = "off";
  if (pending) status = "pending";
  else if (broken) status = "incomplete";
  else if (fired) status = "on";

  return {
    status,
    fired,
    bullishDivergence,
    oversold,
    rsi: rsi != null && Number.isFinite(rsi) ? rsi : null,
    elevatedFear,
    fearValue,
    fearLabel: fear && fear.label ? fear.label : null,
    fearState,
    fearMessage: fear && fear.message ? fear.message : "",
    divState,
    divReason: divergence && divergence.reason ? divergence.reason : "",
    primary,
    levels,
    levelsAllBuy,
  };
}

export function whaleConfluenceRead(model) {
  if (!model || model.state === "loading") {
    return {
      state: "loading",
      supportive: false,
      label: "Loading",
      detail: "The whale score is still loading. It is not treated as a buy while it loads.",
    };
  }
  if (!model.available || model.score == null) {
    return {
      state: "unavailable",
      supportive: false,
      label: "Unavailable",
      detail:
        (model && model.error) ||
        "Whale score unavailable. This row is skipped. It is not filled with a neutral or a buy.",
    };
  }
  const quiet = model.band.id === "quiet";
  let detail;
  if (model.capitulationBackdrop) {
    detail =
      "Score is in the ≥ 0.90 zone and spot volume is in the top 20% of its 3-year window. That is the capitulation-style backdrop on this score. It is still only context.";
  } else if (model.band.id === "capitulation") {
    detail =
      "Score is in the ≥ 0.90 zone. The volume flag is not on, so this is not the high-score-plus-high-volume backdrop.";
  } else if (model.band.id === "waking") {
    detail = "Score is at or above 0.60 (whales waking) and below 0.90. Extra bullish context only.";
  } else {
    detail = "Score is below 0.60, so it does not add bullish confluence.";
  }
  return {
    state: "ready",
    supportive: !quiet,
    tone: model.band.tone,
    label: model.band.label,
    score: model.score,
    detail,
  };
}

// ----- network -----

function storage() {
  try {
    if (typeof localStorage === "undefined") return null;
    const k = "__sd_whale_probe";
    localStorage.setItem(k, "1");
    localStorage.removeItem(k);
    return localStorage;
  } catch {
    return null;
  }
}

function readCache(asset, now) {
  const store = storage();
  if (!store) return null;
  try {
    const all = JSON.parse(store.getItem(CACHE_KEY) || "null");
    const row = all && all[asset];
    if (!row || row.version !== CACHE_VERSION || !row.model || !row.model.available) return null;
    if (now - row.savedAt > CACHE_TTL) return null;
    return row.model;
  } catch {
    return null;
  }
}

function writeCache(asset, model) {
  const store = storage();
  if (!store || !model || !model.available) return;
  try {
    const all = JSON.parse(store.getItem(CACHE_KEY) || "{}") || {};
    all[asset] = { version: CACHE_VERSION, savedAt: Date.now(), model: { ...model, stale: false, staleReason: null } };
    store.setItem(CACHE_KEY, JSON.stringify(all));
  } catch {
    /* quota or private mode — the live figures still render */
  }
}

async function fetchJson(url, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    const text = await res.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    if (!res.ok) {
      const msg = body && body.error && (body.error.message || body.error.type)
        ? body.error.message || body.error.type
        : "HTTP " + res.status;
      throw new Error(msg);
    }
    if (body && body.error) throw new Error(body.error.message || "Request failed");
    return body;
  } catch (err) {
    if (err && err.name === "AbortError") throw new Error("timed out");
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchCoinMetrics(asset) {
  const params =
    "assets=" + asset +
    "&metrics=" + CM_METRICS +
    "&frequency=1d&start_time=2019-01-01&page_size=10000";
  let url = CM_BASE + "?" + params;
  const rows = [];
  for (let page = 0; url && page < 8; page++) {
    const body = await fetchJson(url, 20000);
    if (body && Array.isArray(body.data)) rows.push(...body.data);
    url = body && body.next_page_url ? body.next_page_url : null;
  }
  return rows.filter((r) => r && r.asset === asset);
}

async function fetchBcChart(name) {
  const url = BC_BASE + "/" + name + "?timespan=8years&sampled=false&format=json&cors=true";
  return fetchJson(url, 15000);
}

function chartByDay(chart) {
  const map = new Map();
  const values = chart && Array.isArray(chart.values) ? chart.values : [];
  for (const p of values) {
    const y = num(p && p.y);
    const x = num(p && p.x);
    if (y == null || x == null) continue;
    const day = new Date(x * 1000).toISOString().slice(0, 10);
    map.set(day, y);
  }
  return map;
}

export async function fetchWhaleRaw(asset) {
  const sources = {
    coinmetrics: { ok: false, error: "" },
    blockchain: asset === "btc" ? { ok: false, error: "" } : { ok: false, skipped: true },
  };
  let rows;
  try {
    rows = await fetchCoinMetrics(asset);
    sources.coinmetrics = { ok: true, rows: rows.length };
  } catch (err) {
    sources.coinmetrics = {
      ok: false,
      error: "CoinMetrics Community failed (" + (err.message || "network error") + "). No whale score is shown.",
    };
    return { ok: false, asset, sources, error: sources.coinmetrics.error };
  }
  if (!rows.length) {
    sources.coinmetrics = { ok: false, error: "CoinMetrics Community returned no " + asset.toUpperCase() + " rows." };
    return { ok: false, asset, sources, error: sources.coinmetrics.error };
  }

  let volMap = null;
  let cntMap = null;
  if (asset === "btc") {
    try {
      const [vol, cnt] = await Promise.all([
        fetchBcChart("estimated-transaction-volume-usd"),
        fetchBcChart("n-transactions"),
      ]);
      volMap = chartByDay(vol);
      cntMap = chartByDay(cnt);
      if (!volMap.size || !cntMap.size) {
        sources.blockchain = { ok: false, error: "blockchain.com charts came back empty" };
        volMap = null;
        cntMap = null;
      } else {
        sources.blockchain = { ok: true };
      }
    } catch (err) {
      sources.blockchain = {
        ok: false,
        error: err.message || "request failed",
      };
    }
  }

  const byDay = new Map();
  for (const row of rows) {
    const day = String(row.time || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    const inflow = num(row.FlowInExUSD);
    const outflow = num(row.FlowOutExUSD);
    byDay.set(day, {
      exchangeFlow: inflow != null && outflow != null ? inflow + outflow : null,
      spotVolume: num(row.volume_reported_spot_usd_1d),
      activeAddresses: num(row.AdrActCnt),
      transferCount: num(row.TxTfrCnt),
    });
  }
  const dates = [...byDay.keys()].sort();
  const series = {
    exchangeFlow: [],
    spotVolume: [],
    activeAddresses: [],
    transferCount: [],
    avgSettlement: [],
  };
  for (const day of dates) {
    const row = byDay.get(day);
    series.exchangeFlow.push(row.exchangeFlow);
    series.spotVolume.push(row.spotVolume);
    series.activeAddresses.push(row.activeAddresses);
    series.transferCount.push(row.transferCount);
    if (volMap && cntMap) {
      const vol = volMap.get(day);
      const cnt = cntMap.get(day);
      series.avgSettlement.push(vol != null && cnt ? vol / cnt : null);
    } else {
      series.avgSettlement.push(null);
    }
  }
  if (asset !== "btc") delete series.avgSettlement;
  return { ok: true, asset, dates, series, sources };
}

const inflight = new Map();

export function loadWhaleModel(asset, opts = {}) {
  const force = !!(opts && opts.force);
  const key = asset + (force ? ":force" : "");
  if (!force) {
    const cached = readCache(asset, Date.now());
    if (cached) return Promise.resolve(cached);
  }
  if (inflight.has(key)) return inflight.get(key);
  const job = (async () => {
    const raw = await fetchWhaleRaw(asset);
    if (!raw.ok) {
      const stale = readAnyCache(asset);
      if (stale) {
        return { ...stale, stale: true, staleReason: raw.error };
      }
      return {
        available: false,
        asset,
        assetLabel: ASSET_LABEL[asset] || asset,
        error: raw.error,
        sources: raw.sources,
        fetchedAt: Date.now(),
      };
    }
    const model = computeWhaleModel(raw);
    if (model.available) writeCache(asset, model);
    return model;
  })().finally(() => inflight.delete(key));
  inflight.set(key, job);
  return job;
}

function readAnyCache(asset) {
  const store = storage();
  if (!store) return null;
  try {
    const all = JSON.parse(store.getItem(CACHE_KEY) || "null");
    const row = all && all[asset];
    if (!row || row.version !== CACHE_VERSION || !row.model || !row.model.available) return null;
    return row.model;
  } catch {
    return null;
  }
}

// ----- rendering (strings only; the chart is drawn by drawWhaleChart) -----

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtUsd(v) {
  if (v == null || !Number.isFinite(v)) return "—";
  const sign = v < 0 ? "−" : "";
  const abs = Math.abs(v);
  if (abs >= 1e12) return sign + "$" + (abs / 1e12).toFixed(2) + "T";
  if (abs >= 1e9) return sign + "$" + (abs / 1e9).toFixed(2) + "B";
  if (abs >= 1e6) return sign + "$" + (abs / 1e6).toFixed(2) + "M";
  if (abs >= 1e3) return sign + "$" + (abs / 1e3).toFixed(1) + "K";
  return sign + "$" + abs.toFixed(0);
}

function fmtCount(v) {
  if (v == null || !Number.isFinite(v)) return "—";
  return Math.round(v).toLocaleString("en-US");
}

function fmtVal(comp) {
  return comp.format === "usd" ? fmtUsd(comp.value) : fmtCount(comp.value);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function fmtDay(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || "");
  if (!m) return iso || "—";
  return Number(m[3]) + " " + MONTHS[Number(m[2]) - 1] + " " + m[1] + " UTC";
}

function fmtFetched(ms) {
  if (!ms) return "—";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

function formulaHtml() {
  const weights = COMPONENTS.map(
    (c) => "<li><b>" + esc(c.label) + "</b> — nominal weight " + (c.weight * 100).toFixed(0) +
      "%. " + esc(c.about) + " <span class=\"whale-src\">" + esc(c.source) + "</span></li>"
  ).join("");
  return (
    "<details class=\"whale-formula\" open>" +
    "<summary>How the SignalDesk Whale Activity Score is calculated</summary>" +
    "<p>This is <b>not</b> Benjamin Cowen's score. His weighting is proprietary. " +
    "He describes inputs we cannot read from a free, keyless, browser-safe API: " +
    "the count of transactions over $100k, the count over $1M, the share of $1M+ " +
    "among the $100k+ transactions, and the average size inside each of those bands. " +
    "CoinMetrics Community returns 403 for mean transfer value without a paid key. " +
    "Blockchair's free tier is a 24-hour snapshot and rate-limits filtered history. " +
    "mempool.space has no multi-year dollar-band history. The inputs below are proxies, and they are labeled as proxies.</p>" +
    "<p>For each input that loaded, take the latest daily value and rank it against the trailing " +
    WINDOW_DAYS + " days (3 years) with a midrank percentile: " +
    "(days strictly below today + half of the days tied with today) ÷ days with a reading. " +
    "Days with no reading are skipped. An input with fewer than " + MIN_OBS +
    " readings is dropped. A flat series lands near 0.50, not at 1.</p>" +
    "<p>Score = Σ (nominal weight × percentile) ÷ Σ (nominal weights of the inputs that loaded). " +
    "At least " + MIN_COMPONENTS + " inputs are required. The score and the volume percentile are rounded to two decimals before the thresholds are applied, so the label matches the number on screen.</p>" +
    "<ul class=\"whale-weights\">" + weights + "</ul>" +
    "<p>Bands: <b>≥ 0.90</b> historical capitulation zone, <b>≥ 0.60</b> whales waking, otherwise quiet. " +
    "Volume flag: reported spot-volume percentile <b>≥ 0.80</b> versus that same window. " +
    "A capitulation-style backdrop on <em>this</em> score means the score is in the ≥ 0.90 zone <em>and</em> the volume flag is on. " +
    "Cowen has said prior cycle lows came with his score near 0.9 plus high volume. That sentence is about his score, not this one.</p>" +
    "</details>"
  );
}

function sourceFooter(model) {
  const cm = "CoinMetrics Community (keyless, CC BY-NC 4.0, non-commercial)";
  const bc = model && model.asset === "btc"
    ? " · blockchain.com charts (keyless, BTC average size only)"
    : "";
  const asOf = model && model.asOf ? " Data through " + fmtDay(model.asOf) + "." : "";
  const fetched = model && model.fetchedAt ? " Fetched " + fmtFetched(model.fetchedAt) + "." : "";
  return (
    "<p class=\"val-source\">Source: " + cm + bc + "." + asOf + fetched +
    " SignalDesk Whale Activity Score is our formula, not Benjamin Cowen's. Not financial advice.</p>"
  );
}

export function renderWhalePanel(model, opts = {}) {
  const showHistory = !!opts.showHistory;
  if (!model || !model.available) {
    const err = (model && model.error) || "Whale activity is unavailable right now.";
    return (
      "<p class=\"val-empty-note\">" + esc(err) + "</p>" +
      "<p class=\"whale-honest\">No score is shown. SignalDesk does not substitute a placeholder or a cached guess when it has never loaded a real read.</p>" +
      formulaHtml() +
      sourceFooter(model || {})
    );
  }

  const scorePct = Math.max(0, Math.min(100, model.score * 100));
  const vol = model.volume || { available: false };
  let volumeHtml;
  if (!vol.available) {
    volumeHtml = "<div class=\"whale-flag\"><b>Volume flag unavailable.</b> " + esc(vol.reason || "Spot volume did not load.") + " The flag is not assumed to be low or high.</div>";
  } else if (vol.high) {
    volumeHtml =
      "<div class=\"whale-flag high\"><b>High volume.</b> Spot volume " + fmtUsd(vol.value) +
      " is the " + vol.percentileShown.toFixed(2) + " percentile of its trailing " + vol.windowN.toLocaleString("en-US") +
      "-day window (" + (vol.ratio != null ? vol.ratio.toFixed(2) + "×" : "—") +
      " the window average of " + fmtUsd(vol.mean) + "). The flag turns on at 0.80.</div>";
  } else {
    volumeHtml =
      "<div class=\"whale-flag\"><b>Volume not elevated.</b> Spot volume " + fmtUsd(vol.value) +
      " is the " + vol.percentileShown.toFixed(2) + " percentile of its trailing " + vol.windowN.toLocaleString("en-US") +
      "-day window (" + (vol.ratio != null ? vol.ratio.toFixed(2) + "×" : "—") +
      " the window average of " + fmtUsd(vol.mean) + "). High volume means percentile ≥ 0.80.</div>";
  }

  let backdrop;
  if (model.capitulationBackdrop) {
    backdrop =
      "<p class=\"whale-callout hot\">Capitulation-style backdrop on this score: the score is in the ≥ 0.90 zone and spot volume is elevated. " +
      "That pairing is what Cowen has described around prior cycle lows on <em>his</em> score. This number is the SignalDesk score.</p>";
  } else if (model.band.id === "capitulation" && vol.available && !vol.high) {
    backdrop =
      "<p class=\"whale-callout\">The score is in the capitulation zone, and the volume flag is off. " +
      "The high-score-plus-high-volume pairing is not present on this read.</p>";
  } else {
    backdrop = "";
  }

  const rows = model.components.map((c) =>
    "<tr><td><div class=\"whale-in\">" + esc(c.label) + "</div><div class=\"whale-about\">" + esc(c.about) + "</div></td>" +
    "<td>" + fmtVal(c) + "</td>" +
    "<td>" + c.percentileShown.toFixed(2) + " <span class=\"whale-of\">of " + c.windowN.toLocaleString("en-US") + " days</span></td>" +
    "<td>" + (c.effectiveWeight * 100).toFixed(1) + "%</td></tr>"
  ).join("");
  const omitted = (model.omitted || []).map((o) => "<li><b>" + esc(o.label) + " omitted.</b> " + esc(o.reason) + "</li>").join("");

  const stale = model.stale
    ? "<p class=\"whale-stale\">Live refresh failed (" + esc(model.staleReason || "source error") +
      "). The figures below are the last successful read, fetched " + fmtFetched(model.fetchedAt) +
      ", data through " + fmtDay(model.asOf) + ". They are earlier real readings, not a placeholder.</p>"
    : "";

  let historyHtml;
  if (!showHistory) {
    historyHtml =
      "<div class=\"upsell\" onclick=\"window.__openPricing && window.__openPricing()\">🔒 History chart and the confluence input are on Pro.<br><span class=\"upsell-cta\">Upgrade →</span></div>";
  } else if (!model.history || model.history.length < 2) {
    historyHtml = "<p class=\"val-empty-note\">Not enough scored days to draw the history chart yet. The current score above is still a real read.</p>";
  } else {
    historyHtml =
      "<div class=\"whale-chart-wrap\"><canvas id=\"whaleChart\" class=\"whale-chart\"></canvas>" +
      "<div class=\"whale-legend\"><span><i class=\"lg-line\"></i> score</span>" +
      "<span><i class=\"whale-swatch warm\"></i> 0.60 whales waking</span>" +
      "<span><i class=\"whale-swatch hot\"></i> 0.90 capitulation zone</span></div></div>";
  }

  return (
    stale +
    "<div class=\"whale-top\">" +
      "<div class=\"whale-dial " + model.band.tone + "\">" + model.score.toFixed(2) + "<span>0 to 1</span></div>" +
      "<div class=\"whale-meta\">" +
        "<div class=\"whale-name\">SignalDesk Whale Activity Score · " + esc(model.assetLabel) + "</div>" +
        "<div class=\"whale-band " + model.band.tone + "\">" + esc(model.band.label) + "</div>" +
        "<div class=\"whale-sub\">" + (model.asset === "btc"
          ? "Exchange flow, spot volume, active addresses, transfer count, and average on-chain settlement size. Proxies, not Cowen's proprietary score."
          : "Exchange flow, spot volume, active addresses, and transfer count. Average settlement size is omitted on this asset. Proxies, not Cowen's proprietary score.") + "</div>" +
      "</div>" +
    "</div>" +
    "<div class=\"whale-gauge\" aria-hidden=\"true\">" +
      "<span class=\"whale-zone warm\"></span><span class=\"whale-zone hot\"></span>" +
      "<span class=\"whale-now\" style=\"left:" + scorePct.toFixed(2) + "%\"></span>" +
    "</div>" +
    "<div class=\"whale-scale\"><span>0</span><span>0.60</span><span>0.90</span><span>1</span></div>" +
    volumeHtml +
    backdrop +
    "<div class=\"table-wrap\"><table class=\"whale-table\"><thead><tr><th>Input (proxy)</th><th>Latest</th><th>3-year percentile</th><th>Weight</th></tr></thead><tbody>" +
    rows + "</tbody></table></div>" +
    (omitted ? "<ul class=\"whale-omitted\">" + omitted + "</ul>" : "") +
    formulaHtml() +
    historyHtml +
    "<p class=\"whale-confluence-note\">On Pro this score is an extra row on the Confluence card. Hadi's buy still requires a regular bullish RSI divergence, RSI ≤ 30, elevated fear, and every indicator level reading buy. The whale row does not replace any of those.</p>" +
    sourceFooter(model)
  );
}

export function renderRegimeWhale(model) {
  if (!model || !model.available) {
    const err = (model && model.error) || "Bitcoin whale activity is unavailable.";
    return (
      "<div class=\"rg-whale rg-whale-bad\"><div class=\"rg-whale-k\">Crypto signal · Bitcoin</div>" +
      "<p>SignalDesk Whale Activity Score is unavailable. " + esc(err) + " No number is shown.</p></div>"
    );
  }
  const vol = model.volume && model.volume.available
    ? (model.volume.high ? "High volume" : "Volume not elevated") + " · percentile " + model.volume.percentileShown.toFixed(2)
    : "Volume flag unavailable";
  const stale = model.stale ? " · stale read (live refresh failed)" : "";
  return (
    "<div class=\"rg-whale\">" +
      "<div class=\"rg-whale-k\">Crypto signal · Bitcoin</div>" +
      "<div class=\"rg-whale-v\"><span class=\"rg-whale-score " + model.band.tone + "\">" + model.score.toFixed(2) + "</span> " +
      esc(model.band.label) + "</div>" +
      "<div class=\"rg-whale-sub\">SignalDesk Whale Activity Score · " + vol + " · through " + fmtDay(model.asOf) + stale +
      ". Our formula, not Cowen's. Context for the tape, not a trade.</div>" +
    "</div>"
  );
}

export function renderConfluencePanel(hadi, whaleRead) {
  const badge = {
    on: ["on", "Hadi's buy is on"],
    off: ["off", "Hadi's buy is off"],
    pending: ["pending", "Hadi's buy is waiting on an input"],
    incomplete: ["off", "Hadi's buy can't be confirmed"],
  }[hadi.status] || ["off", "Hadi's buy is off"];

  const divRow = divRowHtml(hadi);
  const rsiRow = gateRow(
    hadi.oversold,
    "RSI oversold",
    hadi.rsi == null
      ? "RSI is not available on this chart, so this gate cannot read buy."
      : "RSI " + hadi.rsi.toFixed(1) + ". This gate reads buy at " + RSI_OVERSOLD + " or below."
  );
  const fearRow = fearRowHtml(hadi);
  const levelTone = hadi.levels.length && hadi.levelsAllBuy ? "yes" : hadi.levels.length ? "no" : "wait";
  const levelBits = hadi.levels.map((l) => {
    const tone = l.buy ? "yes" : "no";
    const word = l.buy ? "buy" : "not buy";
    return "<li class=\"" + tone + "\"><b>" + esc(l.label) + "</b> — " + word +
      (l.note ? " · " + esc(l.note) : "") + "</li>";
  }).join("");
  const levelRow =
    "<div class=\"cf-row " + levelTone + "\"><div class=\"cf-mark\">" + (hadi.levelsAllBuy ? "Buy" : "No") + "</div>" +
    "<div><div class=\"cf-name\">Every indicator level</div>" +
    "<div class=\"cf-detail\">Buy means a vote above " + LEVEL_BUY.toFixed(2) + ", the same cutoff as the signal breakdown. " +
    (hadi.levelsAllBuy ? "Every level on the full desk is a buy." : "At least one level is not a buy, so this gate is off.") +
    "</div><ul class=\"cf-levels\">" + levelBits + "</ul></div></div>";

  const whaleRow = whaleRowHtml(whaleRead);

  const foot =
    hadi.status === "on"
      ? "All four gates are on. The whale row is not one of them."
      : hadi.status === "pending"
        ? "A required input is still loading. The buy is not declared on or off yet."
        : hadi.status === "incomplete"
          ? "A required input failed or is missing. The buy stays unconfirmed. Nothing was filled in."
          : "The buy stays off until every gate above is on. A high whale score does not override that.";

  return (
    "<div class=\"cf-head\"><span class=\"cf-badge " + badge[0] + "\">" + esc(badge[1]) + "</span></div>" +
    "<p class=\"cf-lead\">Hadi's buy is a regular bullish RSI divergence, while RSI is oversold (≤ " + RSI_OVERSOLD +
    "), with elevated fear (Fear &amp; Greed ≤ " + FEAR_ELEVATED_MAX + "), and every full-desk indicator level reading buy. " +
    "The whale score is a fifth, extra row. It never flips this badge.</p>" +
    divRow + rsiRow + fearRow + levelRow + whaleRow +
    "<p class=\"cf-foot\">" + foot + "</p>" +
    "<p class=\"val-source\">Educational context, not financial advice. Divergence uses the same swing rules as the RSI panel. Fear &amp; Greed is Alternative.me. Indicator votes are the full desk, including levels your signal card may hide on a lower plan.</p>"
  );
}

function gateRow(on, name, detail) {
  return (
    "<div class=\"cf-row " + (on ? "yes" : "no") + "\"><div class=\"cf-mark\">" + (on ? "Buy" : "No") + "</div>" +
    "<div><div class=\"cf-name\">" + esc(name) + "</div><div class=\"cf-detail\">" + esc(detail) + "</div></div></div>"
  );
}

function divRowHtml(hadi) {
  if (hadi.divState === "loading") {
    return "<div class=\"cf-row wait\"><div class=\"cf-mark\">…</div><div><div class=\"cf-name\">Bullish RSI divergence</div><div class=\"cf-detail\">Still reading swings.</div></div></div>";
  }
  if (hadi.divState === "unavailable") {
    return "<div class=\"cf-row wait\"><div class=\"cf-mark\">—</div><div><div class=\"cf-name\">Bullish RSI divergence</div><div class=\"cf-detail\">" +
      esc(hadi.divReason || "Divergence couldn't be read. This gate is not treated as a buy.") + "</div></div></div>";
  }
  const p = hadi.primary;
  let detail;
  if (!p) detail = "No active RSI divergence on the recent swings. This gate is off.";
  else if (p.kind === "regular" && p.direction === "bullish") detail = "Regular bullish divergence is active. This gate reads buy.";
  else if (p.direction === "bullish") detail = esc(p.label) + " is active. Hidden bullish is a continuation clue, not the regular bullish divergence this gate requires.";
  else detail = esc(p.label) + " is active. This gate reads buy only for a regular bullish divergence.";
  const on = hadi.bullishDivergence;
  return "<div class=\"cf-row " + (on ? "yes" : "no") + "\"><div class=\"cf-mark\">" + (on ? "Buy" : "No") + "</div><div><div class=\"cf-name\">Bullish RSI divergence</div><div class=\"cf-detail\">" + detail + "</div></div></div>";
}

function fearRowHtml(hadi) {
  if (hadi.fearState === "loading") {
    return "<div class=\"cf-row wait\"><div class=\"cf-mark\">…</div><div><div class=\"cf-name\">Elevated fear</div><div class=\"cf-detail\">Fear &amp; Greed is still loading. This gate is not assumed.</div></div></div>";
  }
  if (hadi.fearState === "error") {
    return "<div class=\"cf-row wait\"><div class=\"cf-mark\">—</div><div><div class=\"cf-name\">Elevated fear</div><div class=\"cf-detail\">Fear &amp; Greed failed (" +
      esc(hadi.fearMessage || "source error") + "). This gate is not treated as a buy.</div></div></div>";
  }
  const detail = "Fear & Greed " + (hadi.fearValue == null ? "—" : hadi.fearValue) +
    (hadi.fearLabel ? " · " + hadi.fearLabel : "") +
    ". Elevated means 44 or below (Fear or Extreme Fear).";
  return gateRow(hadi.elevatedFear, "Elevated fear", detail);
}

function whaleRowHtml(read) {
  const r = read || { state: "loading", detail: "" };
  if (r.state === "loading") {
    return "<div class=\"cf-row extra\"><div class=\"cf-mark\">…</div><div><div class=\"cf-name\">Whale activity <span class=\"cf-extra\">extra</span></div><div class=\"cf-detail\">Loading the SignalDesk score. It is not counted as a buy in the meantime, and Hadi's gates are unchanged.</div></div></div>";
  }
  if (r.state === "unavailable") {
    return "<div class=\"cf-row extra\"><div class=\"cf-mark\">—</div><div><div class=\"cf-name\">Whale activity <span class=\"cf-extra\">extra</span></div><div class=\"cf-detail\">" +
      esc(r.detail) + " Hadi's four gates are unchanged.</div></div></div>";
  }
  const tone = r.supportive ? "yes" : "no";
  const mark = r.supportive ? "Context" : "Quiet";
  return "<div class=\"cf-row extra " + tone + "\"><div class=\"cf-mark\">" + mark + "</div><div><div class=\"cf-name\">Whale activity <span class=\"cf-extra\">extra</span></div>" +
    "<div class=\"cf-detail\"><b>" + (r.score != null ? r.score.toFixed(2) : "—") + "</b> · " + esc(r.label) + ". " +
    esc(r.detail) + " This row does not turn Hadi's buy on or off.</div></div></div>";
}

export function drawWhaleChart(canvas, history) {
  if (!canvas || !history || history.length < 2) return;
  const dpr = (typeof window !== "undefined" && window.devicePixelRatio) || 1;
  const cssW = canvas.clientWidth || 640;
  const cssH = 180;
  canvas.width = Math.round(cssW * dpr);
  canvas.height = Math.round(cssH * dpr);
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);

  const padL = 36;
  const padR = 12;
  const padT = 16;
  const padB = 22;
  const t0 = Date.parse(history[0].t);
  const t1 = Date.parse(history[history.length - 1].t);
  const span = t1 > t0 ? t1 - t0 : 1;
  const x = (t) => padL + ((Date.parse(t) - t0) / span) * (cssW - padL - padR);
  const y = (s) => padT + (1 - Math.max(0, Math.min(1, s))) * (cssH - padT - padB);

  function band(y0, y1, color) {
    ctx.fillStyle = color;
    ctx.fillRect(padL, y(y1), cssW - padL - padR, y(y0) - y(y1));
  }
  band(0, 0.6, "rgba(138,148,166,0.06)");
  band(0.6, 0.9, "rgba(209,183,58,0.10)");
  band(0.9, 1, "rgba(255,138,76,0.16)");

  ctx.font = "11px Inter, system-ui, sans-serif";
  ctx.fillStyle = "#8a94a6";
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  for (const level of [0, 0.6, 0.9, 1]) {
    ctx.strokeStyle = level === 0.6 ? "rgba(209,183,58,0.85)" : level === 0.9 ? "rgba(255,138,76,0.9)" : "rgba(138,148,166,0.25)";
    ctx.lineWidth = level === 0 || level === 1 ? 1 : 1.25;
    ctx.beginPath();
    ctx.moveTo(padL, y(level));
    ctx.lineTo(cssW - padR, y(level));
    ctx.stroke();
    ctx.fillText(level.toFixed(1) === "0.0" || level.toFixed(1) === "1.0" ? String(level) : level.toFixed(2).replace(/0$/, ""), padL - 6, y(level));
  }

  ctx.beginPath();
  history.forEach((p, i) => {
    const px = x(p.t);
    const py = y(p.s);
    if (i) ctx.lineTo(px, py);
    else ctx.moveTo(px, py);
  });
  ctx.strokeStyle = "#4c9aff";
  ctx.lineWidth = 1.75;
  ctx.stroke();

  const last = history[history.length - 1];
  ctx.beginPath();
  ctx.arc(x(last.t), y(last.s), 3.2, 0, Math.PI * 2);
  ctx.fillStyle = "#4c9aff";
  ctx.fill();

  ctx.fillStyle = "#8a94a6";
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  ctx.fillText(history[0].t, padL, cssH - 6);
  ctx.textAlign = "right";
  ctx.fillText(last.t, cssW - padR, cssH - 6);
}
