// candles.js
// Fail-closed checks for OHLCV bars. A missing or broken series must become a
// reason string, never a throw and never a trade. Callers decide what "enough
// bars" means; this only checks shape.

// Returns { ok, reason, candles }. On failure candles is empty.
export function describeCandles(input) {
  if (input == null) return fail("Market data is missing.");
  if (!Array.isArray(input)) return fail("Market data is malformed: expected a candle array.");
  if (input.length === 0) return fail("Market data is missing.");

  const candles = [];
  for (let i = 0; i < input.length; i++) {
    const bar = normalizeBar(input[i]);
    if (!bar) {
      return fail(
        `Market data is malformed: bar ${i} is missing a finite positive open, high, low, and close.`
      );
    }
    candles.push(bar);
  }
  return { ok: true, reason: null, candles };
}

function normalizeBar(bar) {
  if (!bar || typeof bar !== "object" || Array.isArray(bar)) return null;
  const open = num(bar.open);
  const high = num(bar.high);
  const low = num(bar.low);
  const close = num(bar.close);
  if (![open, high, low, close].every((n) => Number.isFinite(n) && n > 0)) return null;
  if (!(high >= low)) return null;
  let volume = 0;
  if (bar.volume != null && bar.volume !== "") {
    volume = num(bar.volume);
    if (!Number.isFinite(volume) || volume < 0) return null;
  }
  return { time: bar.time ?? null, open, high, low, close, volume };
}

function num(v) {
  if (typeof v === "number") return v;
  if (typeof v === "string" && v.trim() !== "") return Number(v);
  return NaN;
}

function fail(reason) {
  return { ok: false, reason, candles: [] };
}
