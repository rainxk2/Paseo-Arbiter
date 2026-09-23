#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { IS_REPOSITORY_LAYOUT } from "./test-roots.mjs";

if (!IS_REPOSITORY_LAYOUT) {
  console.log("SKIP modular installer test outside the source repository");
  process.exit(0);
}

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const installer = path.join(repo, "machinery", "install.mjs");
const home = mkdtempSync(path.join(tmpdir(), "arbiter-install-"));
const skill = (name) => path.join(home, ".codex", "skills", name, "SKILL.md");
const run = (...args) => spawnSync(process.execPath, [installer, "--home", home, ...args], {
  cwd: repo,
  encoding: "utf8",
  timeout: 60_000,
});

try {
  const invalid = run("--modules", "unknown", "--no-configs");
  assert.equal(invalid.status, 2, invalid.stdout + invalid.stderr);
  assert.equal(existsSync(path.join(home, ".committee")), false);

  const committee = run("--modules", "committee", "--no-configs");
  assert.equal(committee.status, 0, committee.stdout + committee.stderr);
  assert.ok(existsSync(skill("committee")));
  assert.ok(existsSync(skill("committee-member")));
  assert.equal(existsSync(skill("orchestration")), false);
  assert.equal(existsSync(path.join(home, ".committee", "seats.json")), false);

  const orchestration = run("--modules", "orchestration", "--no-configs");
  assert.equal(orchestration.status, 0, orchestration.stdout + orchestration.stderr);
  assert.ok(existsSync(skill("orchestration")));
  assert.ok(existsSync(skill("orchestration-role")));
  assert.equal(existsSync(skill("arbiter-loop")), false);

  const loop = run("--modules", "loop", "--no-configs");
  assert.equal(loop.status, 0, loop.stdout + loop.stderr);
  assert.ok(existsSync(skill("arbiter-loop")));
  assert.ok(existsSync(path.join(home, ".committee", "tests", "run-all.mjs")));
  assert.equal(existsSync(path.join(home, ".committee", "loop.json")), false);

  const check = run("--modules", "loop", "--no-configs", "--check");
  assert.equal(check.status, 0, check.stdout + check.stderr);
  assert.match(check.stdout, /check: 0 file\(s\) would change/);

  const seats = path.join(home, ".committee", "seats.json");
  assert.equal(run("--modules", "committee").status, 0);
  assert.ok(existsSync(seats));
  assert.equal(existsSync(path.join(home, ".committee", "roles.json")), false);
  const savedSeats = readFileSync(seats, "utf8");
  assert.equal(run("--modules", "orchestration").status, 0);
  assert.ok(existsSync(path.join(home, ".committee", "roles.json")));
  assert.equal(existsSync(path.join(home, ".committee", "loop.json")), false);
  assert.equal(run("--modules", "loop").status, 0);
  assert.ok(existsSync(path.join(home, ".committee", "loop.json")));
  assert.equal(readFileSync(seats, "utf8"), savedSeats);
  console.log("OK modular installer keeps modules and machine settings separate");
} finally {
  if (!path.resolve(home).startsWith(path.resolve(tmpdir()) + path.sep)) {
    throw new Error(`refusing to remove unexpected test directory: ${home}`);
  }
  rmSync(home, { recursive: true, force: true });
}
