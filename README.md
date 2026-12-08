# ▲ SignalDesk — Trading Signal Engine

A transparent, multi-indicator **buy / sell / hold** signal tool that blends
**technical analysis** with **fundamentals**. It pulls real market data, computes
the same indicators professional traders use, and combines them into a single
weighted score — always showing *why*, never a black box.

> ⚠️ **Not financial advice. Read the honesty note at the bottom before using this.**

## Highlights

- **Any asset** — stocks, ETFs, forex, indices, commodities and crypto, via a
  multi-source data layer (Binance/Coinbase/Kraken for crypto, Yahoo Finance for
  everything) with automatic fallback.
- **Free / Lite / Pro tiers** — a working sign-up + subscription front-end. Higher
  tiers unlock more indicators, more timeframes, confidence, the trade plan,
  fundamentals, and a plain-English summary. Owner account unlocks everything and
  can "view as" any tier. (Real payment enforcement needs a backend — see below.)
- **Live news ticker** — scrolling market headlines (CryptoCompare + Yahoo RSS)
  tagged to the listed assets.
- **Search any asset** — type a name or ticker for live Yahoo symbol search
  (stocks, ETFs, funds, crypto, forex, commodities).
- **Income & Growth screener** — curated high-dividend, dividend-growth and
  long-term growth ETF/fund watchlists; click any holding to analyze it.
- **Paper trading** — a simulated $100k portfolio that trades at real live
  prices, with positions, unrealized P&L, an equity-curve performance chart,
  and trade history (stored per user).
- **Portfolio Doctor** — paste your real holdings or upload a broker CSV; it
  analyzes every position at live prices and returns Keep / Trim / Add calls,
  a diversification & concentration read, and quality "ideas to add".
- **Whale activity (BTC & ETH)** — the SignalDesk Whale Activity Score, a
  transparent 0–1 proxy from free CoinMetrics Community series (exchange flow,
  spot volume, active addresses, transfer count) plus, for Bitcoin, average
  on-chain settlement size from blockchain.com. Each input is a trailing 3-year
  percentile; weights are shown in the panel. It is not Benjamin Cowen's
  proprietary score. The current reading is on every tier. The history chart
  and the extra confluence input are Pro. USD-banded whale counts are not
  available keyless, and the panel says so.
- **Stock Ranker** — a ranked quality board across ~145 large/mid caps, scored
  on Profit, Moat, Survival, Stability and Value into an overall grade, with a
  price sparkline plus — unlike other screeners — our live technical Signal and
  a concrete Fair-Value price on every row. Sortable, searchable, **filterable**
  (min grade, Signal = BUY+, undervalued, sector), an **editable universe** (add
  your own tickers), click-through to full analysis, cached 12h. Uses batched
  API calls to stay within the free FMP tier.
- **Business Quality & Value scorecard** (stocks) — five 1–100 lenses
  (profitability, competitive rank vs peers, gross-margin quality, bear-market
  survival, and valuation vs a reasonable P/E with a fair-value estimate),
  averaged into an overall score and letter grade. Uses a free Financial
  Modeling Prep API key (entered in the side menu), with a keyless Yahoo
  fallback.

## What it does

- **Live market data** — pulls OHLCV candles from Binance's public API (no key needed).
  Falls back to a deterministic synthetic series if the network is blocked, so it always runs.
- **9 technical indicators**, each hand-implemented in `js/indicators.js`:
  SMA (20/50/200), EMA (12/26), RSI, MACD, Bollinger Bands, Stochastic, ATR, OBV, ADX.
- **Weighted signal engine** (`js/signals.js`) — every indicator casts a vote in
  `[-1, +1]` with a plain-English reason. Votes are combined by weight into a
  composite score in `[-100, +100]`, gated by ADX trend strength.
- **Confidence score** — measures how much the indicators *agree*, not just the raw score.
- **ATR-based trade plan** — suggested entry, stop-loss (1.5× ATR), and a 2:1
  reward-to-risk target, with position-sizing guidance.
- **Fundamentals layer** — for major crypto assets, scores market-cap rank,
  liquidity/turnover, distance from ATH, 30-day momentum and supply dilution
  (via CoinGecko), then blends it 70/30 with the technical score.
- **Candlestick chart** with SMA/Bollinger overlays and an RSI subpanel, drawn on
  a plain `<canvas>` — no chart libraries, no dependencies at all.

## Run it

It's a static site — no build step, no install.

```bash
# from the repo root
python3 -m http.server 8000
# then open http://localhost:8000
```

Or just open `index.html` directly in a modern browser (Chrome/Firefox/Safari).

## Paper trading bot (no live orders)

The breakout engine under `js/` can rehearse trades on an in-memory paper book.
It does not submit broker orders. Live order entry stays off unless some other
program passes the boolean `live: true` **and** the process environment is
exactly `ALLOW_LIVE_TRADING=I_UNDERSTAND`. This CLI never does that. A string
such as `"true"`, a custom object standing in for the paper broker, or the
arming phrase by itself cannot reach an order hook from these commands.

```bash
npm test          # unit tests, no broker and no credentials
npm run lint      # node --check on every JS file

npm run paper     # one dry-run cycle, writes trade-decisions.paper.jsonl
npm run paper:report -- trade-decisions.paper.jsonl

# Mark whatever is still open, and include flat days through a date.
node js/run-paper.mjs report trade-decisions.paper.jsonl --marks AAA=110 --through 2026-01-05
```

`--live` and `--execute` exit immediately and place nothing. The decision log is
append-only JSONL. `paperPnlReport` replays it with average-cost accounting:
partial fills use `filled_quantity`, fees go into cost basis, and a day with no
shares and no trades is a zero-position day at $0. See `SAFETY.md` for the rails
and `TRADING_LOOP.md` for the cycle. The log path matches `trade-decisions.*`
in `.gitignore`, so a local rehearsal is not committed.

> **Note on data:** Live prices come from `api.binance.com` and fundamentals from
> `api.coingecko.com`, called directly from your browser. Both support CORS, so
> they work from a normal browser. If a network/firewall blocks them, the app
> automatically switches to synthetic demo data (you'll see a note in the status
> bar) so every feature is still exercisable.

## How the signal is built

```
each indicator ──► vote in [-1,+1] + reason
                        │
             × weight × ADX multiplier (trend-followers only)
                        │
                        ▼
        composite score in [-100, +100]  ──►  action band
                        │                       ≥45  STRONG BUY
        confidence = agreement × strength       ≥18  BUY
                        │                       ±18  HOLD
        (+ optional 30% fundamentals blend)    ≤-18  SELL
                                               ≤-45  STRONG SELL
```

Trend-following signals (trend structure, MACD, EMA cross) are amplified when ADX
shows a strong trend and dampened when ADX shows a choppy range — because those
tools fail in sideways markets, while the oscillators (RSI, Stochastic, Bollinger)
are left alone since they work *better* in ranges.

## Project layout

| File | Responsibility |
|------|----------------|
| `index.html` | Layout & UI shell |
| `css/styles.css` | Dark trading-desk theme |
| `js/indicators.js` | Pure TA math (dependency-free) |
| `js/signals.js` | Voting + weighting → decision, confidence, trade plan |
| `js/data.js` | Live/synthetic data + fundamentals scoring |
| `js/app.js` | Wiring, rendering, canvas chart |

## Honest limitations — please read

This tool **cannot tell you "exactly" when to buy or sell**, and it does **not**
make "high-percentage" or guaranteed winning decisions. Anyone — or any app —
claiming that is wrong or lying.

- Technical indicators describe the *past*. They do not predict the future.
- Markets move on news, liquidity, and randomness that no chart can see coming.
- Every indicator here can and will be wrong, sometimes badly, and combining them
  reduces noise but does not remove risk.
- Backtested or "optimal" settings routinely fail on live data (overfitting).

Use this as a **decision-support and learning tool**, not an oracle. Always use a
stop-loss, never risk more than 1–2% of your account on a single trade, and never
trade money you can't afford to lose. Do your own research.
