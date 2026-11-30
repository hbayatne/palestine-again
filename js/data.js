// data.js
// Fetches real OHLCV candles and fundamental metrics. Uses public, key-free,
// CORS-enabled endpoints so the app runs from a static file with no backend.
//
//   Prices/candles : Binance public REST (crypto)  — falls back to synthetic
//   Fundamentals   : CoinGecko public API (crypto)
//
// If the network is blocked or an endpoint fails, we degrade gracefully to a
// deterministic synthetic series so the engine is always demonstrable.
//
// When a Backend API URL is configured (☰ Account), candles are fetched from
// it first — the server reaches Yahoo/Binance directly with no CORS proxy, so
// it's the reliable path for stocks & funds. Without a backend we fall back to
// the keyless public sources below.
import { getApiBase } from "./backend.js";

const BINANCE = "https://api.binance.com/api/v3";
const COINGECKO = "https://api.coingecko.com/api/v3";

// fetch with a hard timeout so a dead/blocked source fails fast instead of
// hanging the whole fallback chain.
async function tfetch(url, ms = 6000) {
  const ctrl = new AbortController();
  const id = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { signal: ctrl.signal });
  } finally {
    clearTimeout(id);
  }
}

// Map friendly interval -> Binance kline interval
export const INTERVALS = {
  "15m": "15m",
  "1h": "1h",
  "4h": "4h",
  "1d": "1d",
  "1w": "1w",
  "1M": "1M",
};

// Tries several public exchanges in order so a regional block on one (e.g.
// Binance is unavailable in some countries) doesn't kill live data. Returns the
// first source that answers; throws only if every source fails.
export function looksLikeCrypto(symbol) {
  return /(USDT|USDC|BUSD)$/i.test(symbol);
}

export async function fetchCandles(symbol, interval = "1d", limit = 400) {
  // Backend first when configured — it proxies Yahoo/Binance server-side with
  // no CORS hop, so stocks & funds load reliably even when the public proxies
  // are down. Then crypto exchanges, then the keyless Yahoo proxy race.
  const sources = [];
  if (getApiBase()) sources.push({ name: "Backend", fn: fromBackend });
  if (looksLikeCrypto(symbol)) {
    sources.push(
      { name: "Binance", fn: fromBinance },
      { name: "Coinbase", fn: fromCoinbase },
      { name: "Kraken", fn: fromKraken }
    );
  }
  sources.push({ name: "Yahoo", fn: fromYahoo });

  const errors = [];
  for (const s of sources) {
    try {
      const c = await s.fn(symbol, interval, limit);
      if (c && c.length) {
        c._source = s.name;
        return c;
      }
    } catch (e) {
      errors.push(`${s.name}: ${e.message}`);
    }
  }
  throw new Error(errors.join(" | ") || "No candle data from any source.");
}

// Server-side data proxy (server/src/marketData.js). Reliable for every asset
// type because the server has no CORS restriction.
async function fromBackend(symbol, interval, limit) {
  const base = getApiBase();
  if (!base) throw new Error("no backend");
  const res = await tfetch(`${base}/api/candles?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}`, 8000);
  if (!res.ok) throw new Error(`${res.status}`);
  const json = await res.json();
  const candles = json && json.candles;
  if (!Array.isArray(candles) || !candles.length) throw new Error("empty");
  return candles.slice(-limit);
}

async function fromBinance(symbol, interval, limit) {
  const url = `${BINANCE}/klines?symbol=${encodeURIComponent(
    symbol
  )}&interval=${INTERVALS[interval] || "1d"}&limit=${limit}`;
  const res = await tfetch(url);
  if (!res.ok) throw new Error(`${res.status}`);
  const raw = await res.json();
  if (!Array.isArray(raw) || raw.length === 0) throw new Error("empty");
  return raw.map((k) => ({
    time: k[0],
    open: +k[1],
    high: +k[2],
    low: +k[3],
    close: +k[4],
    volume: +k[5],
  }));
}

// Coinbase Exchange public candles. product e.g. BTC-USD; granularity in seconds.
const CB_GRAN = { "15m": 900, "1h": 3600, "4h": 21600, "1d": 86400, "1w": 86400 };
async function fromCoinbase(symbol, interval, limit) {
  const product = toDashPair(symbol);
  const gran = CB_GRAN[interval];
  if (!gran) throw new Error(`interval ${interval} unsupported`); // e.g. monthly → let Yahoo handle it
  const url = `https://api.exchange.coinbase.com/products/${product}/candles?granularity=${gran}`;
  const res = await tfetch(url);
  if (!res.ok) throw new Error(`${res.status}`);
  const raw = await res.json(); // [ time, low, high, open, close, volume ], newest first
  if (!Array.isArray(raw) || raw.length === 0) throw new Error("empty");
  return raw
    .map((k) => ({
      time: k[0] * 1000,
      low: +k[1],
      high: +k[2],
      open: +k[3],
      close: +k[4],
      volume: +k[5],
    }))
    .sort((a, b) => a.time - b.time)
    .slice(-limit);
}

// Kraken public OHLC. pair e.g. XBTUSD; interval in minutes.
const KR_MIN = { "15m": 15, "1h": 60, "4h": 240, "1d": 1440, "1w": 10080 };
async function fromKraken(symbol, interval, limit) {
  const pair = toKrakenPair(symbol);
  const mins = KR_MIN[interval];
  if (!mins) throw new Error(`interval ${interval} unsupported`); // e.g. monthly → let Yahoo handle it
  const url = `https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=${mins}`;
  const res = await tfetch(url);
  if (!res.ok) throw new Error(`${res.status}`);
  const data = await res.json();
  if (data.error && data.error.length) throw new Error(data.error.join(","));
  const key = Object.keys(data.result).find((k) => k !== "last");
  const raw = data.result[key]; // [time, open, high, low, close, vwap, volume, count]
  if (!Array.isArray(raw) || raw.length === 0) throw new Error("empty");
  return raw
    .map((k) => ({
      time: k[0] * 1000,
      open: +k[1],
      high: +k[2],
      low: +k[3],
      close: +k[4],
      volume: +k[6],
    }))
    .slice(-limit);
}

// BTCUSDT -> BTC-USD  (Coinbase uses USD, not USDT)
function toDashPair(symbol) {
  const base = symbol.replace(/(USDT|BUSD|USDC|USD)$/i, "");
  return `${base}-USD`;
}
// BTCUSDT -> XBTUSD  (Kraken quirk: BTC is XBT)
function toKrakenPair(symbol) {
  let base = symbol.replace(/(USDT|BUSD|USDC|USD)$/i, "");
  if (base === "BTC") base = "XBT";
  return `${base}USD`;
}

// --- Yahoo Finance: the universal source (stocks, ETFs, forex, indices,
// commodities, crypto). Yahoo doesn't send CORS headers, so we route through
// public CORS proxies. We RACE them in parallel (see proxyRaceJSON) rather than
// trying them one at a time, so one dead/rate-limited proxy can't drop us to
// demo data while a healthy one would have answered. ---
const YF_PROXIES = [
  (u) => `https://corsproxy.io/?url=${encodeURIComponent(u)}`,
  (u) => `https://api.allorigins.win/raw?url=${encodeURIComponent(u)}`,
  (u) => `https://api.codetabs.com/v1/proxy/?quest=${encodeURIComponent(u)}`,
  (u) => `https://thingproxy.freeboard.io/fetch/${u}`,
  (u) => u, // last resort: hit Yahoo directly (works if CORS ever allows it)
];

// Race a request across ALL proxies (and any given target URLs) concurrently
// and resolve with the first response that passes `validate`. This is far more
// resilient than trying proxies one-by-one: a single slow or rate-limited proxy
// no longer blocks the others, and the fastest healthy one wins. Retries the
// whole race once after a short pause, since these public proxies are flaky.
async function proxyRaceJSON(targets, validate, ms = 6000, retries = 1) {
  const list = Array.isArray(targets) ? targets : [targets];
  const runPass = () => {
    const jobs = [];
    for (const t of list) {
      for (const wrap of YF_PROXIES) {
        jobs.push((async () => {
          const res = await tfetch(wrap(t), ms);
          if (!res.ok) throw new Error(String(res.status));
          const json = await res.json();
          if (validate && !validate(json)) throw new Error("invalid shape");
          return json;
        })());
      }
    }
    return Promise.any(jobs); // first job that fulfills wins
  };
  for (let attempt = 0; ; attempt++) {
    try {
      return await runPass();
    } catch (e) {
      if (attempt >= retries) throw new Error("all proxies failed");
      await new Promise((r) => setTimeout(r, 500)); // brief backoff, then retry the race
    }
  }
}
const YF_MAP = {
  "15m": { i: "15m", r: "1mo", agg: 1 },
  "1h": { i: "60m", r: "3mo", agg: 1 },
  "4h": { i: "60m", r: "1y", agg: 4 }, // Yahoo has no 4h; aggregate 4×1h
  "1d": { i: "1d", r: "2y", agg: 1 },
  "1w": { i: "1wk", r: "5y", agg: 1 },
  "1M": { i: "1mo", r: "10y", agg: 1 },
};

// BTCUSDT -> BTC-USD for Yahoo; other symbols (AAPL, EURUSD=X, GC=F, ^GSPC) pass through.
function toYahooSymbol(sym) {
  if (looksLikeCrypto(sym)) return sym.replace(/(USDT|USDC|BUSD)$/i, "-USD");
  return sym;
}

async function fromYahoo(symbol, interval, limit) {
  const m = YF_MAP[interval] || YF_MAP["1d"];
  const ysym = toYahooSymbol(symbol);
  const targets = ["query1.finance.yahoo.com", "query2.finance.yahoo.com"].map(
    (host) => `https://${host}/v8/finance/chart/${encodeURIComponent(ysym)}?range=${m.r}&interval=${m.i}`
  );
  const json = await proxyRaceJSON(targets, (j) => j && j.chart && j.chart.result && j.chart.result[0]);
  const parsed = parseYahoo(json, m.agg, limit);
  if (parsed && parsed.length) return parsed;
  throw new Error("no rows");
}

// Search any asset by name or ticker (stocks, ETFs, funds, crypto, forex…).
// Uses Yahoo's search endpoint through the same CORS proxies.
export async function searchSymbols(query) {
  const q = (query || "").trim();
  if (q.length < 1) return [];
  const target = `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(
    q
  )}&quotesCount=10&newsCount=0`;
  try {
    const json = await proxyRaceJSON(target, (j) => j && Array.isArray(j.quotes), 5000, 0);
    return (json.quotes || [])
      .filter((x) => x.symbol && x.quoteType !== "OPTION")
      .map((x) => ({
        symbol: x.symbol,
        name: x.shortname || x.longname || x.symbol,
        type: (x.quoteType || "").toUpperCase(),
        exchange: x.exchDisp || x.exchange || "",
      }));
  } catch {
    return [];
  }
}

// Latest price for a symbol (used by paper trading + watchlists). Reuses the
// full candle fetch and also returns the day-over-day change.
export async function fetchQuote(symbol) {
  const candles = await fetchCandles(symbol, "1d", 60);
  if (!candles || !candles.length) throw new Error("no price");
  const price = candles[candles.length - 1].close;
  const prev = candles.length > 1 ? candles[candles.length - 2].close : price;
  const changePct = prev ? ((price - prev) / prev) * 100 : 0;
  return { price, prevClose: prev, changePct, source: candles._source };
}

// ===== Fundamentals (for the Value & Quality scorecard) =====
// Reliable fundamentals aren't available keyless anymore, so we use Financial
// Modeling Prep (free API key) when present, and best-effort keyless Yahoo
// quoteSummary via proxy otherwise. Returns a normalized object or null.
const FMP = "https://financialmodelingprep.com/api/v3";
const FMP_STABLE = "https://financialmodelingprep.com/stable";
const FMP_KEY_STORE = "signaldesk_fmp_key";

export function getFmpKey() {
  try {
    return localStorage.getItem(FMP_KEY_STORE) || "";
  } catch {
    return "";
  }
}
export function setFmpKey(k) {
  try {
    if (k && k.trim()) localStorage.setItem(FMP_KEY_STORE, k.trim());
    else localStorage.removeItem(FMP_KEY_STORE);
  } catch {
    /* ignore */
  }
}

// Robust JSON GET that surfaces FMP's actual error text (401/limit/etc).
async function fmpJSON(url) {
  const res = await tfetch(url, 8000);
  const txt = await res.text();
  let j;
  try {
    j = JSON.parse(txt);
  } catch {
    throw new Error(`HTTP ${res.status}: ${txt.slice(0, 90)}`);
  }
  if (j && j["Error Message"]) throw new Error(j["Error Message"]);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return j;
}
// v3 uses path params + apikey; kept for the batched ranker calls.
async function fmpGet(path, key) {
  return fmpJSON(`${FMP}${path}${path.includes("?") ? "&" : "?"}apikey=${encodeURIComponent(key)}`);
}

function pick(o, ...keys) {
  for (const k of keys) if (o && o[k] != null) return o[k];
  return null;
}

// Normalize a profile + ratios-ttm + quarterly income into our shape, tolerating
// the field-name differences between the legacy v3 and newer /stable responses.
function normalizeFmp(p, r, quarters, sym) {
  const q = Array.isArray(quarters) ? quarters : [];
  const epsOf = (x) => +pick(x, "eps", "epsdiluted", "epsDiluted");
  const epsTrend = q.slice(0, 6).map(epsOf).filter((v) => Number.isFinite(v)).reverse();
  const epsTTM = q.slice(0, 4).reduce((s, x) => s + (epsOf(x) || 0), 0);
  const revTTM = q.slice(0, 4).reduce((s, x) => s + (+pick(x, "revenue") || 0), 0) || null;
  const rev0 = pick(q[0], "revenue");
  const rev4 = pick(q[4], "revenue");
  const revenueGrowthPct = rev0 != null && rev4 ? ((rev0 - rev4) / Math.abs(rev4)) * 100 : null;
  const nm = pick(r, "netProfitMarginTTM", "netProfitMargin");
  const gm = pick(r, "grossProfitMarginTTM", "grossProfitMargin");
  const pe = pick(r, "priceEarningsRatioTTM", "priceToEarningsRatioTTM", "peRatioTTM", "peRatio");
  const d2e = pick(r, "debtEquityRatioTTM", "debtToEquityRatioTTM", "debtToEquityTTM", "debtToEquity");
  const cr = pick(r, "currentRatioTTM", "currentRatio");
  const netMarginPct = nm != null ? nm * 100 : null;
  const grossMarginPct = gm != null ? gm * 100 : null;
  return {
    symbol: sym,
    name: pick(p, "companyName") || sym,
    sector: pick(p, "sector"),
    industry: pick(p, "industry"),
    price: numOrNull(pick(p, "price")),
    marketCap: numOrNull(pick(p, "mktCap", "marketCap", "marketCapTTM")),
    beta: numOrNull(pick(p, "beta")),
    eps: epsTTM || null,
    epsTrend: epsTrend.length ? epsTrend : null,
    pe: numOrNull(pe),
    grossMarginPct,
    netMarginPct,
    revenue: revTTM,
    revenueGrowthPct,
    debtToEquity: numOrNull(d2e),
    currentRatio: numOrNull(cr),
    fcfPositive: netMarginPct != null ? netMarginPct > 0 : null,
    source: "Financial Modeling Prep",
  };
}
function numOrNull(v) {
  return v != null && Number.isFinite(+v) ? +v : null;
}

async function fromFMPv3(sym, key) {
  const [p, r, inc] = await Promise.all([
    fmpJSON(`${FMP}/profile/${sym}?apikey=${encodeURIComponent(key)}`),
    fmpJSON(`${FMP}/ratios-ttm/${sym}?apikey=${encodeURIComponent(key)}`),
    fmpJSON(`${FMP}/income-statement/${sym}?period=quarter&limit=6&apikey=${encodeURIComponent(key)}`),
  ]);
  const prof = Array.isArray(p) ? p[0] : p;
  const rat = Array.isArray(r) ? r[0] : r;
  if (!prof && !rat) throw new Error("no rows");
  return normalizeFmp(prof, rat, inc, sym);
}
async function fromFMPStable(sym, key) {
  const [p, r, inc] = await Promise.all([
    fmpJSON(`${FMP_STABLE}/profile?symbol=${sym}&apikey=${encodeURIComponent(key)}`),
    fmpJSON(`${FMP_STABLE}/ratios-ttm?symbol=${sym}&apikey=${encodeURIComponent(key)}`),
    fmpJSON(`${FMP_STABLE}/income-statement?symbol=${sym}&period=quarter&limit=6&apikey=${encodeURIComponent(key)}`),
  ]);
  const prof = Array.isArray(p) ? p[0] : p;
  const rat = Array.isArray(r) ? r[0] : r;
  if (!prof && !rat) throw new Error("no rows");
  return normalizeFmp(prof, rat, inc, sym);
}

// Returns the normalized object, or { __error } describing why it failed.
export async function fetchFundamentalsFull(symbol) {
  const key = getFmpKey();
  let err = "";
  if (key) {
    try { return await fromFMPv3(symbol, key); } catch (e) { err = "v3 " + e.message; }
    try { return await fromFMPStable(symbol, key); } catch (e) { err += " · stable " + e.message; }
  } else {
    err = "no API key";
  }
  try { return await fromYahooFundamentals(symbol); } catch (e) { err += " · yahoo " + e.message; }
  return { __error: err };
}

// Quick diagnostic for the side-menu "Test key" button.
export async function testFmpKey() {
  const key = getFmpKey();
  if (!key) return { ok: false, msg: "No key saved yet." };
  // try v3 then stable
  try {
    const a = await fmpJSON(`${FMP}/profile/AAPL?apikey=${encodeURIComponent(key)}`);
    const p = Array.isArray(a) ? a[0] : a;
    if (p && p.symbol) return { ok: true, msg: `Working (v3) — AAPL @ $${p.price}.` };
  } catch (e) {
    try {
      const a = await fmpJSON(`${FMP_STABLE}/profile?symbol=AAPL&apikey=${encodeURIComponent(key)}`);
      const p = Array.isArray(a) ? a[0] : a;
      if (p && p.symbol) return { ok: true, msg: `Working (stable) — AAPL @ $${p.price}.` };
    } catch (e2) {
      return { ok: false, msg: `${e.message} / ${e2.message}` };
    }
  }
  return { ok: false, msg: "Key accepted but returned no data (plan/endpoint limit?)." };
}

async function fromYahooFundamentals(sym) {
  const target = `https://query1.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(
    sym
  )}?modules=assetProfile,financialData,defaultKeyStatistics,summaryDetail,price`;
  let json = null;
  try {
    json = await proxyRaceJSON(target, (j) => j && j.quoteSummary, 6000, 0);
  } catch {
    /* fall through to the no-data error below */
  }
  const r = json && json.quoteSummary && json.quoteSummary.result && json.quoteSummary.result[0];
  if (!r) throw new Error("no Yahoo fundamentals");
  const fd = r.financialData || {};
  const ks = r.defaultKeyStatistics || {};
  const sd = r.summaryDetail || {};
  const pr = r.price || {};
  const ap = r.assetProfile || {};
  const num = (o) => (o && o.raw != null ? o.raw : null);
  const d2e = num(fd.debtToEquity); // Yahoo reports as a percentage
  return {
    symbol: sym,
    name: pr.longName || pr.shortName || sym,
    sector: ap.sector || null,
    industry: ap.industry || null,
    price: num(pr.regularMarketPrice),
    marketCap: num(pr.marketCap) || num(sd.marketCap),
    beta: num(ks.beta),
    eps: num(ks.trailingEps),
    pe: num(sd.trailingPE),
    grossMarginPct: num(fd.grossMargins) != null ? num(fd.grossMargins) * 100 : null,
    netMarginPct: num(fd.profitMargins) != null ? num(fd.profitMargins) * 100 : null,
    revenue: num(fd.totalRevenue),
    revenueGrowthPct: num(fd.revenueGrowth) != null ? num(fd.revenueGrowth) * 100 : null,
    debtToEquity: d2e != null ? d2e / 100 : null,
    currentRatio: num(fd.currentRatio),
    fcfPositive: num(fd.freeCashflow) != null ? num(fd.freeCashflow) > 0 : null,
    source: "Yahoo Finance",
  };
}

// Batched company profiles (FMP supports comma-separated symbols in ONE call),
// so a large ranker universe costs ~N/50 calls instead of N. Returns a map
// { SYM: {name, sector, price, marketCap, beta} }. Needs an API key.
export async function fetchProfiles(symbols) {
  const key = getFmpKey();
  const out = {};
  if (!key) return out;
  const store = (p) => {
    if (!p || !p.symbol) return;
    out[p.symbol.toUpperCase()] = {
      name: p.companyName || p.symbol,
      sector: p.sector || null,
      price: numOrNull(pick(p, "price")),
      marketCap: numOrNull(pick(p, "mktCap", "marketCap")),
      beta: numOrNull(pick(p, "beta")),
    };
  };
  const chunks = [];
  for (let i = 0; i < symbols.length; i += 50) chunks.push(symbols.slice(i, i + 50));
  for (const chunk of chunks) {
    let got = false;
    try {
      const arr = await fmpGet(`/profile/${chunk.join(",")}`, key);
      for (const p of Array.isArray(arr) ? arr : []) { store(p); got = true; }
    } catch {
      /* v3 failed for this chunk */
    }
    if (got) continue;
    // stable fallback — fetch each symbol individually
    await mapLimit(chunk, 5, async (sym) => {
      try {
        const arr = await fmpJSON(`${FMP_STABLE}/profile?symbol=${sym}&apikey=${encodeURIComponent(key)}`);
        store(Array.isArray(arr) ? arr[0] : arr);
      } catch {
        /* skip */
      }
    });
  }
  return out;
}

// TTM ratios for one symbol (margins, P/E, balance-sheet). Light — 1 call.
export async function fetchRatiosTTM(sym) {
  const key = getFmpKey();
  if (!key) return null;
  const shape = (r) =>
    !r
      ? null
      : {
          grossMarginPct: (() => { const v = pick(r, "grossProfitMarginTTM", "grossProfitMargin"); return v != null ? v * 100 : null; })(),
          netMarginPct: (() => { const v = pick(r, "netProfitMarginTTM", "netProfitMargin"); return v != null ? v * 100 : null; })(),
          pe: numOrNull(pick(r, "priceEarningsRatioTTM", "priceToEarningsRatioTTM", "peRatioTTM", "peRatio")),
          debtToEquity: numOrNull(pick(r, "debtEquityRatioTTM", "debtToEquityRatioTTM", "debtToEquityTTM", "debtToEquity")),
          currentRatio: numOrNull(pick(r, "currentRatioTTM", "currentRatio")),
        };
  try {
    const arr = await fmpGet(`/ratios-ttm/${sym}`, key);
    const r = shape(Array.isArray(arr) ? arr[0] : arr);
    if (r) return r;
    throw new Error("empty");
  } catch {
    try {
      const arr = await fmpJSON(`${FMP_STABLE}/ratios-ttm?symbol=${sym}&apikey=${encodeURIComponent(key)}`);
      return shape(Array.isArray(arr) ? arr[0] : arr);
    } catch {
      return null;
    }
  }
}

// Lightweight peer metrics for competitive ranking (2 calls per peer).
export async function fetchPeerMetrics(sym) {
  const key = getFmpKey();
  if (key) {
    try {
      const [prof, ratios] = await Promise.all([fmpGet(`/profile/${sym}`, key), fmpGet(`/ratios-ttm/${sym}`, key)]);
      const p = Array.isArray(prof) ? prof[0] : null;
      const r = Array.isArray(ratios) ? ratios[0] : null;
      return {
        symbol: sym,
        marketCap: p && p.mktCap != null ? +p.mktCap : null,
        netMarginPct: r && r.netProfitMarginTTM != null ? r.netProfitMarginTTM * 100 : null,
        grossMarginPct: r && r.grossProfitMarginTTM != null ? r.grossProfitMarginTTM * 100 : null,
        revenue: null,
      };
    } catch {
      return null;
    }
  }
  try {
    const f = await fromYahooFundamentals(sym);
    return { symbol: sym, marketCap: f.marketCap, netMarginPct: f.netMarginPct, grossMarginPct: f.grossMarginPct, revenue: f.revenue };
  } catch {
    return null;
  }
}

// Run an async fn over items with bounded concurrency (keeps proxy load sane).
export async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let i = 0;
  async function worker() {
    while (i < items.length) {
      const idx = i++;
      try {
        results[idx] = await fn(items[idx], idx);
      } catch (e) {
        results[idx] = { error: e.message };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

function parseYahoo(json, agg, limit) {
  const r = json && json.chart && json.chart.result && json.chart.result[0];
  if (!r || !r.timestamp) {
    const desc = json && json.chart && json.chart.error && json.chart.error.description;
    throw new Error(desc || "invalid symbol");
  }
  const q = r.indicators.quote[0];
  let candles = r.timestamp
    .map((t, i) => ({
      time: t * 1000,
      open: q.open[i],
      high: q.high[i],
      low: q.low[i],
      close: q.close[i],
      volume: q.volume[i] || 0,
    }))
    .filter((c) => c.open != null && c.close != null && c.high != null && c.low != null);
  if (agg > 1) candles = aggregateCandles(candles, agg);
  return candles.slice(-limit);
}

function aggregateCandles(c, n) {
  const out = [];
  for (let i = 0; i < c.length; i += n) {
    const g = c.slice(i, i + n);
    if (!g.length) continue;
    out.push({
      time: g[0].time,
      open: g[0].open,
      high: Math.max(...g.map((x) => x.high)),
      low: Math.min(...g.map((x) => x.low)),
      close: g[g.length - 1].close,
      volume: g.reduce((s, x) => s + x.volume, 0),
    });
  }
  return out;
}

// Fundamentals for crypto via CoinGecko. `coingeckoId` e.g. "bitcoin".
export async function fetchFundamentals(coingeckoId) {
  if (!coingeckoId) return null;
  const url = `${COINGECKO}/coins/${encodeURIComponent(
    coingeckoId
  )}?localization=false&tickers=false&market_data=true&community_data=false&developer_data=false`;
  const res = await tfetch(url);
  if (!res.ok) throw new Error(`CoinGecko ${res.status}`);
  const d = await res.json();
  const m = d.market_data || {};
  return {
    name: d.name,
    symbol: (d.symbol || "").toUpperCase(),
    marketCap: m.market_cap?.usd ?? null,
    marketCapRank: d.market_cap_rank ?? null,
    volume24h: m.total_volume?.usd ?? null,
    circulating: m.circulating_supply ?? null,
    maxSupply: m.max_supply ?? null,
    ath: m.ath?.usd ?? null,
    athChangePct: m.ath_change_percentage?.usd ?? null,
    change24h: m.price_change_percentage_24h ?? null,
    change7d: m.price_change_percentage_7d ?? null,
    change30d: m.price_change_percentage_30d ?? null,
    change1y: m.price_change_percentage_1y ?? null,
    sentimentUp: d.sentiment_votes_up_percentage ?? null,
  };
}

// Turn raw fundamentals into a -100..100 score with reasons.
export function scoreFundamentals(f) {
  if (!f) return null;
  const reasons = [];
  let score = 0;

  // Liquidity: volume/market-cap turnover. Healthy liquidity is mildly positive.
  if (f.volume24h && f.marketCap) {
    const turnover = f.volume24h / f.marketCap;
    if (turnover > 0.15) { score += 15; reasons.push(`High liquidity (24h turnover ${(turnover * 100).toFixed(1)}%)`); }
    else if (turnover > 0.03) { score += 8; reasons.push(`Healthy liquidity (${(turnover * 100).toFixed(1)}% turnover)`); }
    else { score -= 5; reasons.push(`Thin liquidity (${(turnover * 100).toFixed(1)}% turnover)`); }
  }

  // Market-cap rank as a quality/size proxy.
  if (f.marketCapRank) {
    if (f.marketCapRank <= 10) { score += 15; reasons.push(`Top-10 asset (rank #${f.marketCapRank})`); }
    else if (f.marketCapRank <= 50) { score += 8; reasons.push(`Large-cap (rank #${f.marketCapRank})`); }
    else if (f.marketCapRank > 200) { score -= 10; reasons.push(`Small-cap (rank #${f.marketCapRank}) — higher risk`); }
  }

  // Distance from all-time high: deep discounts = value opportunity but also weakness.
  if (f.athChangePct != null) {
    if (f.athChangePct > -15) { score -= 10; reasons.push(`Near ATH (${f.athChangePct.toFixed(0)}%) — limited upside, froth risk`); }
    else if (f.athChangePct < -75) { score += 12; reasons.push(`Deeply discounted (${f.athChangePct.toFixed(0)}% from ATH) — value zone`); }
    else { score += 4; reasons.push(`${f.athChangePct.toFixed(0)}% from ATH`); }
  }

  // Medium-term momentum (30d) as a fundamental-trend tilt.
  if (f.change30d != null) {
    if (f.change30d > 20) { score += 12; reasons.push(`Strong 30d momentum (+${f.change30d.toFixed(0)}%)`); }
    else if (f.change30d > 0) { score += 5; reasons.push(`Positive 30d (+${f.change30d.toFixed(0)}%)`); }
    else if (f.change30d < -20) { score -= 12; reasons.push(`Weak 30d (${f.change30d.toFixed(0)}%)`); }
    else { score -= 4; reasons.push(`Negative 30d (${f.change30d.toFixed(0)}%)`); }
  }

  // Supply pressure: uncapped or huge dilution ahead is a mild negative.
  if (f.maxSupply && f.circulating) {
    const pctOut = f.circulating / f.maxSupply;
    if (pctOut < 0.6) { score -= 6; reasons.push(`${(pctOut * 100).toFixed(0)}% of max supply circulating — dilution ahead`); }
    else { score += 4; reasons.push(`${(pctOut * 100).toFixed(0)}% of supply circulating — low dilution`); }
  } else if (!f.maxSupply) {
    reasons.push("No hard supply cap (inflationary)");
  }

  score = Math.max(-100, Math.min(100, score));
  return { score, reasons };
}

// Deterministic synthetic OHLCV so the app always works offline. Includes
// trend, cycles and volatility clustering so indicators produce varied output.
export function syntheticCandles(seedStr = "DEMO", n = 400) {
  let seed = 0;
  for (const ch of seedStr) seed = (seed * 31 + ch.charCodeAt(0)) % 2147483647;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  const candles = [];
  let price = 100 + rand() * 200;
  let vol = 0.02;
  const now = Date.now();
  for (let i = 0; i < n; i++) {
    const trend = Math.sin(i / 40) * 0.004 + Math.sin(i / 13) * 0.002;
    vol = Math.max(0.008, vol * 0.94 + (rand() * 0.03) * 0.06); // vol clustering
    const shock = (rand() - 0.5) * vol * 4;
    const open = price;
    const close = Math.max(0.01, open * (1 + trend + shock));
    const high = Math.max(open, close) * (1 + rand() * vol);
    const low = Math.min(open, close) * (1 - rand() * vol);
    const volume = 1000 + rand() * 5000 * (1 + Math.abs(shock) * 20);
    candles.push({
      time: now - (n - i) * 86400000,
      open,
      high,
      low,
      close,
      volume,
    });
    price = close;
  }
  return candles;
}

async function safeText(res) {
  try {
    return (await res.text()).slice(0, 140);
  } catch {
    return "";
  }
}
