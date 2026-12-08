// run-paper.mjs
// Paper-only entry point. This file cannot submit a live order.
//
//   npm run paper
//   npm run paper:report -- trade-decisions.paper.jsonl
//   node js/run-paper.mjs report trade-decisions.paper.jsonl --marks AAA=110 --through 2026-01-05
//
// --live and --execute are refused. ALLOW_LIVE_TRADING is ignored: the executor
// is constructed with live left off, so the injected hook is never called.

import { readFileSync, existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { runCycle } from "./live-loop.mjs";
import * as guard from "./risk-guard.js";
import { createDecisionLog } from "./decision-log.mjs";
import { createRobinhoodExecutor, liveTradingArmed } from "./robinhood-exec.mjs";
import { paperPnlReport, formatPaperPnlReport } from "./paper-report.mjs";

export const DEFAULT_LOG = "trade-decisions.paper.jsonl";

export function parsePaperArgs(argv) {
  const out = { cmd: "cycle", log: DEFAULT_LOG, marks: {}, through: null, positionals: [], forbid: null };
  const args = [...argv];
  if (args[0] === "report" || args[0] === "cycle") out.cmd = args.shift();
  while (args.length) {
    const a = args.shift();
    if (a === "--live" || a === "--execute" || a === "live") out.forbid = a;
    else if (a === "--log") out.log = args.shift() || "";
    else if (a === "--marks") Object.assign(out.marks, parseMarks(args.shift() || ""));
    else if (a === "--through") out.through = args.shift() || "";
    else if (a.startsWith("--marks=")) Object.assign(out.marks, parseMarks(a.slice("--marks=".length)));
    else out.positionals.push(a);
  }
  if (out.cmd === "report" && out.positionals[0]) out.log = out.positionals[0];
  return out;
}

export function parseMarks(text) {
  const marks = {};
  if (!text) return marks;
  for (const part of String(text).split(",")) {
    const [sym, px] = part.split("=");
    if (!sym || px == null || px === "") continue;
    const n = Number(px);
    if (Number.isFinite(n)) marks[sym.trim().toUpperCase()] = n;
  }
  return marks;
}

// Builds an executor with the live flag omitted and proves the injected hook
// is not called, even when ALLOW_LIVE_TRADING is already set in the environment.
export async function provePaperLock() {
  let called = false;
  const ex = createRobinhoodExecutor({
    placeEquityOrder: async () => { called = true; return { state: "queued" }; },
    accountNumber: "PAPER-LOCK-CHECK",
  });
  const res = await ex.execute({
    type: "ENTER", symbol: "AAA", side: "LONG", shares: 1, entry: 10, approved: true,
  });
  if (called || res.paper !== true || res.dryRun !== true || ex.live !== false) {
    throw new Error("Paper lock failed: the live order hook was reachable.");
  }
  return { ok: true, armedIgnored: liveTradingArmed(), hookCalled: false };
}

export function readPaperLog(file) {
  if (!file) return { ok: false, reason: "No decision log path was given." };
  if (!existsSync(file)) {
    return { ok: false, reason: `No decision log at ${file}. Run \`npm run paper\` first.` };
  }
  let text;
  try { text = readFileSync(file, "utf8"); }
  catch (err) {
    return { ok: false, reason: `Cannot read ${file} (${err.code || err.message}).` };
  }
  const records = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try { records.push(JSON.parse(line)); }
    catch { records.push({ malformed: line }); }
  }
  return { ok: true, records };
}

export function reportFromRecords(records, opts = {}) {
  return paperPnlReport(records, { marks: opts.marks || {}, through: opts.through || undefined });
}

async function runPaperCycle(logPath) {
  const lock = await provePaperLock();
  const equity = 10000;
  const cfg = guard.defaultConfig(equity);
  const decisionLog = createDecisionLog({ path: logPath });
  let executeCalls = 0;
  const buy = async () => ({
    action: "BUY", setup: "bull_flag", shares: 10, entry: 100,
    stop: 95, target: 115, notional: 1000, riskDollars: 50, confidence: 70,
    plan: "LONG 10 @ 100",
  });
  const res = await runCycle({
    getEquity: async () => equity,
    getCash: async () => equity,
    fetchCandles: async () => [{ time: 0, open: 100, high: 101, low: 99, close: 100, volume: 1000 }],
    execute: async () => { executeCalls += 1; },
    decisionLog,
    log: () => {},
  }, ["AAA"], guard.newState(equity), cfg, { evaluate: buy, cycleId: "paper" });
  if (executeCalls !== 0 || res.dryRun !== true) {
    throw new Error("Paper cycle called execute(). Refusing to continue.");
  }
  return { lock, res, decisionLog };
}

async function main() {
  const args = parsePaperArgs(process.argv.slice(2));
  if (args.forbid) {
    console.error(`Refusing ${args.forbid}. This command is paper-only and cannot place a live order.`);
    process.exit(2);
  }
  if (!args.log) {
    console.error("A decision log path is required.");
    process.exit(1);
  }
  if (liveTradingArmed()) {
    console.error("ALLOW_LIVE_TRADING is set. This command ignores it and stays on the paper broker.");
  }

  if (args.cmd === "report") {
    const loaded = readPaperLog(args.log);
    if (!loaded.ok) {
      console.error(loaded.reason);
      process.exit(1);
    }
    console.log(formatPaperPnlReport(reportFromRecords(loaded.records, args)));
    return;
  }

  const cycle = await runPaperCycle(args.log);
  console.log("Paper lock: active. Live order hook was not called.");
  if (cycle.lock.armedIgnored) console.log("Arming phrase ignored.");
  console.log(`Dry-run cycle: dryRun=${cycle.res.dryRun} proposals=${cycle.res.actions.length}`);
  console.log(`Decision log: ${args.log}`);
  console.log(formatPaperPnlReport(paperPnlReport(cycle.decisionLog, { marks: args.marks, through: args.through || undefined })));
}

const invoked = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invoked) {
  main().catch((err) => {
    console.error(err?.message || err);
    process.exit(1);
  });
}
