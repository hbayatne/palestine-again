// Syntax check for every JS module. There is no separate linter config in this
// repo; `npm run lint` runs `node --check` so a broken file fails CI the same
// way a test failure does.
import { readdirSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";

const SKIP = new Set(["node_modules", ".git"]);

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const p = path.join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (/\.(mjs|cjs|js)$/.test(name)) out.push(p);
  }
  return out;
}

const files = walk(".");
let failed = 0;
for (const file of files) {
  const res = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  if (res.status !== 0) {
    failed += 1;
    process.stderr.write(`${file}\n${res.stderr || res.stdout || ""}\n`);
  }
}
if (failed) {
  process.stderr.write(`${failed} file(s) failed syntax check\n`);
  process.exit(1);
}
console.log(`syntax ok (${files.length} files)`);
