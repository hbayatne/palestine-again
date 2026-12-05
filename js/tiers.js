// tiers.js — subscription plan definitions and the feature matrix.
// Higher tiers unlock more indicators, more timeframes, and richer, easier-to-
// read output. Prices are placeholders for when the product is monetized.

export const TIERS = {
  free: {
    id: "free",
    name: "Free",
    price: "$0",
    priceNote: "forever",
    tagline: "Get a feel for the market.",
    // which indicator voters feed the signal
    voters: ["trend", "rsi", "macd"],
    timeframes: ["1d"],
    confidence: false,
    tradePlan: false,
    fundamentals: false,
    plainEnglish: false,
    sentiment: false,
    chart: true,
    screener: false,
    paperTrading: false,
    doctor: false,
    whaleHistory: false,
    whaleConfluence: false,
    perks: [
      "Buy / Sell / Hold signal",
      "3 core indicators",
      "Daily timeframe",
      "Any asset (stocks, crypto, forex)",
      "Whale activity score (current reading)",
    ],
    locked: [
      "Confidence score",
      "Trade plan (entry / stop / target)",
      "Full indicator suite",
      "Fundamentals",
      "Screener & paper trading",
      "Whale history chart & confluence input",
    ],
  },
  lite: {
    id: "lite",
    name: "Lite",
    price: "$9",
    priceNote: "/month",
    tagline: "For the active trader.",
    voters: ["trend", "rsi", "macd", "stoch", "bollinger", "emaCross"],
    timeframes: ["1h", "4h", "1d", "1w", "1M"],
    confidence: true,
    tradePlan: true,
    fundamentals: false,
    plainEnglish: false,
    sentiment: true,
    chart: true,
    screener: true,
    paperTrading: false,
    doctor: false,
    whaleHistory: false,
    whaleConfluence: false,
    perks: [
      "Everything in Free, plus:",
      "6 indicators",
      "Confidence score",
      "ATR trade plan (entry / stop / target)",
      "Hourly → monthly timeframes",
      "Income & Growth screener",
      "Fear & Greed + Accumulation Radar",
      "Edge analytics (historical hit-rate & expectancy)",
    ],
    locked: [
      "Fundamentals analysis",
      "Plain-English summary",
      "Paper-trading simulator",
      "Whale history chart & confluence input",
    ],
  },
  pro: {
    id: "pro",
    name: "Pro",
    price: "$29",
    priceNote: "/month",
    tagline: "The full trading desk.",
    voters: "all",
    timeframes: ["15m", "1h", "4h", "1d", "1w", "1M"],
    confidence: true,
    tradePlan: true,
    fundamentals: true,
    plainEnglish: true,
    sentiment: true,
    chart: true,
    screener: true,
    paperTrading: true,
    doctor: true,
    whaleHistory: true,
    whaleConfluence: true,
    perks: [
      "Everything in Lite, plus:",
      "Full 7-indicator suite + ADX trend gate",
      "Fundamentals scoring & blend",
      "Plain-English signal summary",
      "All timeframes incl. 15-minute",
      "Paper-trading portfolio simulator",
      "Whale activity history chart",
      "Whale score as an extra confluence input",
    ],
    locked: [],
  },
};

export const TIER_ORDER = ["free", "lite", "pro"];

export function tierRank(id) {
  return TIER_ORDER.indexOf(id);
}

// Given a tier and the full list of voter keys, return the allowed subset.
export function allowedVoters(tier, allKeys) {
  if (!tier || tier.voters === "all") return allKeys.slice();
  return allKeys.filter((k) => tier.voters.includes(k));
}
