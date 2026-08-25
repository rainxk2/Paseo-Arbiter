#!/usr/bin/env node
// Runs every test in this directory. `node ~/.committee/tests/run-all.mjs`
//
// Run it after touching the transport library, any runner, or the loop driver. It is fast — no
// agents are spawned and nothing costs tokens — so there is no reason to skip it.

import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TEST_ROOTS } from "./test-roots.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

const SUITES = [
  ["transport", "test-transport.mjs", []],
  ["runners", "test-runners.mjs", []],
  ["escalation brake", "test-escalation-brake.mjs", [path.join(HERE, "fixtures-escalation")]],
  ["loop reopen", "test-reopen.mjs", []],
];

console.log(
  `test roots:\n  committee home: ${TEST_ROOTS.committeeHome}\n` +
    `  transport: ${TEST_ROOTS.transport}\n  skills: ${TEST_ROOTS.skills}\n` +
    `  driver: ${TEST_ROOTS.driver}`,
);

function run(file, args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(HERE, file), ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => resolve({ code, out }));
    child.on("error", (e) => resolve({ code: -1, out: String(e.message) }));
  });
}

let failed = 0;
const summary = [];
for (const [name, file, args] of SUITES) {
  const { code, out } = await run(file, args);
  const last = out.trim().split("\n").filter(Boolean).pop() || "(no output)";
  if (code !== 0) {
    failed++;
    console.log(`\n=== ${name} — FAILED ===`);
    console.log(out.trim().split("\n").filter((l) => /^FAIL|failed/.test(l)).join("\n") || out.trim().slice(-2000));
  }
  summary.push(`${code === 0 ? "PASS" : "FAIL"}  ${name.padEnd(18)} ${last}`);
}

console.log(`\n${summary.join("\n")}`);
console.log(failed === 0 ? "\nall suites passed" : `\n${failed} suite(s) failed`);
process.exit(failed === 0 ? 0 : 1);
