#!/usr/bin/env node
// Runs every test in this directory. `node ~/.committee/tests/run-all.mjs`
//
// Run it after touching the transport library, any runner, or the loop driver. It is fast — no
// agents are spawned and nothing costs tokens — so there is no reason to skip it.

import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { TEST_ROOTS } from "./test-roots.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

const SUITES = [
  ["modular installer", "test-install.mjs", []],
  ["transport", "test-transport.mjs", []],
  ["runners", "test-runners.mjs", []],
  ["verification", "test-verification.mjs", []],
  ["final report", "test-build-report.mjs", []],
  ["plugin settings", "test-plugin-settings.mjs", []],
  ["escalation brake", "test-escalation-brake.mjs", [path.join(HERE, "fixtures-escalation")]],
  ["loop reopen", "test-reopen.mjs", []],
];

console.log(
  `test roots:\n  committee home: ${TEST_ROOTS.committeeHome}\n` +
    `  transport: ${TEST_ROOTS.transport}\n  skills: ${TEST_ROOTS.skills}\n` +
    `  driver: ${TEST_ROOTS.driver}`,
);

const CHILD_ENV = {
  ...process.env,
  COMMITTEE_HOME: TEST_ROOTS.committeeHome,
  COMMITTEE_SKILLS: TEST_ROOTS.skills,
};

function spawnChild(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: CHILD_ENV,
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => resolve({ code, out }));
    child.on("error", (e) => resolve({ code: -1, out: String(e.message) }));
  });
}

function run(file, args) {
  return spawnChild([path.join(HERE, file), ...args]);
}

let failed = 0;
const summary = [];

// Keep the header honest: this is the same child environment and spawn shape used for every
// suite. If a future change drops either root from `run`, this check must fail before the suites
// can report a green result about a different source tree.
{
  const rootsUrl = pathToFileURL(path.join(HERE, "test-roots.mjs")).href;
  const probe = await spawnChild([
    "--input-type=module",
    "-e",
    `const { TEST_ROOTS } = await import(${JSON.stringify(rootsUrl)}); process.stdout.write(JSON.stringify(TEST_ROOTS));`,
  ]);

  let childRoots = null;
  if (probe.code === 0) {
    try {
      childRoots = JSON.parse(probe.out);
    } catch {
      // The failure below includes the child's raw output.
    }
  }
  const mismatches = childRoots
    ? Object.keys(TEST_ROOTS).filter((key) => childRoots[key] !== TEST_ROOTS[key])
    : Object.keys(TEST_ROOTS);
  if (probe.code !== 0 || !childRoots || mismatches.length) {
    failed++;
    console.log("\n=== root agreement ??FAILED ===");
    console.log(probe.out.trim() || `child exited with code ${probe.code}`);
    if (mismatches.length) console.log(`mismatched roots: ${mismatches.join(", ")}`);
  } else {
    console.log("\nOK  child resolved the same test roots as the parent");
  }
}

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
