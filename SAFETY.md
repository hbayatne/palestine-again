# Safety rails & engine review

This document covers the portfolio safety layer added on top of the breakout /
change-of-structure engine, plus the findings from reviewing that engine.

## How to run

```bash
npm test            # 100 unit tests (node --test); no broker, no credentials
npm run lint        # node --check on every JS file
npm run paper       # one dry-run cycle and a paper P&L report
npm run paper:report -- trade-decisions.paper.jsonl
npm run safety:demo # shows every rail firing, end-to-end, no broker
npm run loop:demo   # the full strategy stack in SAFE propose mode
```

`npm run paper` and `npm run paper:report` are the supported way to rehearse.
Both refuse `--live` / `--execute`. `ALLOW_LIVE_TRADING` is ignored there: the
executor is built with `live` left off, so the injected order hook is not called.

## The rails (all enforced in code)

| Rail | Where | Behaviour |
|------|-------|-----------|
| **Paper / dry-run default-ON** | `live-loop.mjs` | `dryRun` is ON unless *explicitly* set `false`. While ON, `execute()` is never called — not even for exits. A new strategy is paper-only until a human turns it live. |
| **Live-order latch** | `robinhood-exec.mjs` | The injected `placeEquityOrder` runs only when `live` is the boolean `true` **and** `ALLOW_LIVE_TRADING` is exactly `I_UNDERSTAND`. The strings `"true"`, `"false"`, `1`, and `"yes"` stay on the paper broker. Unset, `"true"`, `"1"`, a different case, or surrounding whitespace refuses. `live: true` alone is not enough. |
| **In-memory paper broker** | `paper-broker.mjs` | Default venue inside the executor. Anything other than boolean `live: true` fills against a fake cash balance in this process. An unmarked object passed as `paper` is ignored, so a live client cannot be substituted by accident. No socket, no credentials. |
| **Paper P&L report** | `paper-report.mjs` | `paperPnlReport(decisionLog)` replays paper rows into realized and unrealized P&L. Partial fills use `filled_quantity`. Fees are added to average cost and subtracted from sell proceeds. `byDay` includes gap days; a day with no shares and no trades is a zero-position day at $0. When `PAPER_FILL` rows exist they are the book, so proposal rows are not counted twice. Live `SENT` rows and `dryRun: false` decisions are ignored. |
| **Human approval before any buy** | `live-loop.mjs` | Every `ENTER` (buy) requires `deps.approve(action)` to return truthy. No approver, a falsy answer, or an approver that throws ⇒ the buy stays a proposal (`AWAITING_APPROVAL`). Fails **closed**. Exits/scale-outs reduce risk and do not need approval. |
| **Daily max-loss kill switch (3%)** | `risk-guard.js` | `canTrade` returns a **hard** halt when the account is down ≥ 3% on the day (`startOfDayEquity → equity`, marked-to-market). The loop stops scanning for the rest of the day; it re-arms on the next day rollover. |
| **15% per-name cap** | `strategy.js` + `risk-guard.js` | Sizing is the *smaller* of the risk-based size and 15% of equity (`cappedByPct` flags when the cap bound). The guard re-checks `notional + value-already-held ≤ 15%` as a backstop. |
| **30% cash floor** | `risk-guard.js` | A buy that would drop spendable cash below 30% of equity is blocked (soft skip — a cheaper name may still fit). Enforced whenever the loop supplies `getCash()`. |
| **Append-only decision log** | `decision-log.mjs` | Every decision — proposed, placed, skipped, blocked — is appended (fs flag `a`) as JSONL (or CSV). No update/delete API exists, by design. Secret-like fields are redacted. |

Pre-existing guards kept: max-drawdown kill (15% from peak, now with intraday
peak ratcheting via `markEquity`), min-equity floor, max concurrent positions,
max trades/day, and no-pyramiding.

### Live execution adapter (`robinhood-exec.mjs`)

The only place an approved decision becomes a real order. The broker function is
**injected** (`placeEquityOrder`) — this module imports no MCP tool and reads no
credentials — and the live call is unreachable unless every gate below passes:

1. `live` is anything other than the boolean `true` (**the default**): the order
   fills on the in-memory paper broker. `execute()` still returns `dryRun: true`
   and the order it would have sent. The injected `placeEquityOrder` is not called.
   `"true"`, `1`, and `"yes"` are this path on purpose.
2. **Environment latch.** On the live path (`live === true`), `execute()` throws
   `LIVE_TRADING_LOCKED` unless `ALLOW_LIVE_TRADING` is exactly `I_UNDERSTAND`.
   The throw happens before the injected function runs, and the attempt is not
   paper-filled either. A malformed order on the armed path is refused with
   `blocked` and still does not call the hook. Setting the variable does nothing
   while `live` is not boolean `true`.
3. A BUY must arrive `approved === true` (the loop stamps this only after a human
   yes). An unapproved buy is refused here too, so an upstream wiring mistake
   still cannot place it.
4. Shorting is refused outright (cash-only account); it also refuses when `live`
   but no `accountNumber` is set.

So there are **two independent dry-run switches** — the loop's `dryRun` and the
adapter's `live` — plus the environment latch and the approval gate.
`test/robinhood-exec.test.mjs` proves the injected `placeEquityOrder` is never
called in default mode, that the live path throws for every value other than
`I_UNDERSTAND`, and that the mock is called exactly once only when live, armed,
and approved.

### Paper P&L

`paperPnlReport` (and `formatPaperPnlReport`) in `js/paper-report.mjs` read a
decision log — a `{ readAll() }` logger or an array of its records — and replay
paper trades with average-cost accounting. Pass `{ marks: { AAA: 123.45 } }` to
mark open positions, and `{ through: "2026-01-05" }` to extend the daily calendar
across flat days. A zero-position day (no open shares, no trades) contributes
$0. It does not place orders.

The loop treats a bad quote as data, not as a trade. A thrown `fetchCandles`, a
non-array payload, or a bar without a finite positive OHLC is logged as
`DATA_ERROR` and that symbol is skipped. One broken name does not stop the
scan, and it does not call `execute()`. A thrown `getEquity()` aborts the cycle
the same way. `evaluate()` returns `NO_TRADE` for the same bad input instead of
throwing.

### Hard vs soft halts
`canTrade` now tags each block `hard` (account-wide: kill switch, drawdown,
daily loss, equity floor, max concurrent / trades-per-day) or soft (this name
only: per-name cap, cash floor, pyramiding). The loop `break`s the scan on a
hard halt and `continue`s past a soft one — replacing the previous brittle
regex match on the reason string.

## Engine review — findings

Reviewed `patterns.js` (pivots / structure / BOS / CHoCH / classical patterns),
`strategy.js`, and `mtf.js`.

**Fixed**
- *Drawdown measured from a stale peak.* `peakEquity` only updated on day
  rollover, so an intraday pump-then-dump understated drawdown vs. the kill
  threshold. Added `markEquity()` (called each cycle) to ratchet the high-water
  mark. *(risk-guard.js)*
- *Brittle hard-halt detection.* The loop decided whether to stop scanning by
  regex-matching the guard's human-readable reason. Replaced with an explicit
  `hard` boolean. *(risk-guard.js / live-loop.mjs)*
- *No concentration or cash enforcement at sizing time.* Added the 15% cap into
  `evaluate()` sizing and the cash floor into the guard. *(strategy.js / risk-guard.js)*

**Documented (left as-is — behaviour-preserving, flagged for the author)**
- `strategy.evaluate`: the final `if (rr < o.minRR) return no(...)` is **dead
  code** — `rr` is reassigned to `o.minRR` one line above when the measured move
  is too small, so the reward:risk gate can never reject; it *projects* a minRR
  target instead. This appears intentional (the comment says "else project a
  minRR target"), so behaviour was left unchanged, but the dead branch is
  misleading.
- `patterns.structure`: trend is read from the last two pivot highs and last two
  pivot lows **independently**, not from the strictly-alternating swing sequence;
  an `H2`/`L2` pair that isn't actually adjacent in time can misclassify a noisy
  range as a trend. BOS/CHoCH compare `lastClose` to the most recent *confirmed*
  pivot (which lags by `right` bars), so in a strong trend BOS can read as
  near-continuous. Usable as a coarse filter; not a precise structure model.
- `patterns.cupAndHandle`: `leftRim` is simply `closes[0]` of the window (not a
  detected local high) and is compared against a `rightRim` taken from highs —
  mixing close vs. high and assuming the window starts at the rim. Rim symmetry
  can pass coincidentally.
- `patterns.headAndShoulders`: the returned `armed` flag is never consumed by
  the strategy (which recomputes the break), so it is effectively dead metadata.

None of the documented items are crashes or safety issues; they affect
signal *quality*, which is exactly what the dry-run default + human approval +
append-only log exist to contain while the edge is validated forward.
