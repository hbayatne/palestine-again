// The paper CLI must refuse live flags and still build a report from a log.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  parsePaperArgs, provePaperLock, readPaperLog, reportFromRecords,
} from "../js/run-paper.mjs";
import { LIVE_TRADING_ENV, LIVE_TRADING_PHRASE } from "../js/robinhood-exec.mjs";

test("argument parsing keeps report mode on a log path and records a live flag as forbidden", () => {
  const cycle = parsePaperArgs(["--marks", "aaa=110,bbb=nope"]);
  assert.equal(cycle.cmd, "cycle");
  assert.equal(cycle.marks.AAA, 110);
  assert.equal(cycle.marks.BBB, undefined);
  const report = parsePaperArgs(["report", "book.jsonl", "--through", "2026-01-05", "--live"]);
  assert.equal(report.cmd, "report");
  assert.equal(report.log, "book.jsonl");
  assert.equal(report.through, "2026-01-05");
  assert.equal(report.forbid, "--live");
});

test("provePaperLock does not call the hook, even if the arming phrase is set", async () => {
  const prev = process.env[LIVE_TRADING_ENV];
  process.env[LIVE_TRADING_ENV] = LIVE_TRADING_PHRASE;
  try {
    const res = await provePaperLock();
    assert.equal(res.ok, true);
    assert.equal(res.hookCalled, false);
    assert.equal(res.armedIgnored, true);
  } finally {
    if (prev === undefined) delete process.env[LIVE_TRADING_ENV];
    else process.env[LIVE_TRADING_ENV] = prev;
  }
});

test("a missing report file and a malformed line fail without throwing", () => {
  const missing = readPaperLog(path.join(os.tmpdir(), `missing-paper-${Date.now()}.jsonl`));
  assert.equal(missing.ok, false);
  assert.match(missing.reason, /No decision log/);

  const file = path.join(os.tmpdir(), `paper-log-${Date.now()}.jsonl`);
  fs.writeFileSync(file, [
    "not-json",
    JSON.stringify({ kind: "ENTER", symbol: "AAA", side: "LONG", shares: 2, entry: 10, dryRun: true, ts: "2026-02-01T15:00:00Z" }),
    JSON.stringify({ kind: "EXIT", symbol: "AAA", side: "LONG", shares: 2, price: 12, dryRun: true, ts: "2026-02-01T20:00:00Z" }),
  ].join("\n"));
  try {
    const loaded = readPaperLog(file);
    assert.equal(loaded.ok, true);
    const report = reportFromRecords(loaded.records, { through: "2026-02-02" });
    assert.equal(report.realizedPnl, 4);
    assert.ok(report.warnings.some((w) => w.reason === "malformed-record"));
    const flat = report.byDay.find((d) => d.day === "2026-02-02");
    assert.equal(flat.zeroPosition, true);
    assert.equal(flat.realizedPnl, 0);
  } finally {
    fs.unlinkSync(file);
  }
});

test("the CLI refuses --live and does not stay running", () => {
  const res = spawnSync(process.execPath, ["js/run-paper.mjs", "--live"], { encoding: "utf8" });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /paper-only/);
});

test("the report command prints P&L for a paper log and errors on a missing file", () => {
  const file = path.join(os.tmpdir(), `paper-cli-${Date.now()}.jsonl`);
  fs.writeFileSync(file, JSON.stringify({
    kind: "ENTER", symbol: "AAA", side: "LONG", shares: 1, entry: 20, dryRun: true,
  }) + "\n");
  try {
    const ok = spawnSync(process.execPath, ["js/run-paper.mjs", "report", file, "--marks", "AAA=25"], { encoding: "utf8" });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /realized: \$0\.00/);
    assert.match(ok.stdout, /unrealized: \$5\.00/);
    assert.match(ok.stdout, /total: \$5\.00/);
  } finally {
    fs.unlinkSync(file);
  }
  const missing = spawnSync(process.execPath, ["js/run-paper.mjs", "report", file], { encoding: "utf8" });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /No decision log/);
});
