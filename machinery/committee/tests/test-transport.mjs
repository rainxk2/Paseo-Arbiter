// Unit tests for the shared Paseo transport.
//
// Written because a parser bug sat here for hours doing damage while nothing reported an error:
// `lastJsonObject` sliced from the *last* `{`, which on `paseo inspect --json` lands inside a
// nested array and returns null. Two callers silently stopped working — a reviewer was never told
// where the work was, and the idle check never fired so failed workers were waited on until their
// deadline instead of seconds. No exception, no log line, no failing test.
//
// Every parser case here runs against **real captured CLI output** in `fixtures-paseo/`, not
// hand-written JSON. A fixture that is invented cannot catch a shape you did not imagine, which is
// exactly the class of bug this file exists for. Recapture them with the commands named below when
// the CLI changes.

import { execFileSync, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { TEST_ROOTS, pathToFileURL } from "./test-roots.mjs";

const HERE = TEST_ROOTS.tests;
const FIX = path.join(HERE, "fixtures-paseo");
const T = await import(pathToFileURL(TEST_ROOTS.transport).href);
const FAST_ENTRY = await import(pathToFileURL(path.join(HERE, "..", "lib", "fast-launch-entry.mjs")).href);
const FAST_LAUNCH = await import(pathToFileURL(path.join(HERE, "..", "lib", "paseo-fast-launch.mjs")).href);
const PROTOCOL = await import(pathToFileURL(path.join(HERE, "..", "lib", "fast-launch-protocol.mjs")).href);

let failures = 0;
let checks = 0;
function check(ok, label, detail = "") {
  checks++;
  if (!ok) failures++;
  console.log(`${ok ? "OK  " : "FAIL"}  ${label}${detail ? `  — ${detail}` : ""}`);
}
const eq = (got, want, label) => check(got === want, label, got === want ? "" : `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
const fixture = (name) => readFileSync(path.join(FIX, name), "utf8");
const section = (s) => console.log(`\n— ${s}`);

async function withEnvironment(values, work) {
  const previous = new Map(Object.keys(values).map((key) => [key, process.env[key]]));
  try {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = String(value);
    }
    return await work();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function makeFakePaseo() {
  const dir = path.join(os.tmpdir(), `transport-fake-paseo-${process.pid}-${Date.now()}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });

  const source = String.raw`#!/usr/bin/env node
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const mode = process.env.FAKE_PASEO_MODE || "";
const stateFile = process.env.FAKE_PASEO_STATE || "fake-paseo-state";
if (process.env.FAKE_PASEO_ARGS_FILE) writeFileSync(process.env.FAKE_PASEO_ARGS_FILE, JSON.stringify(args));

if (args[0] === "run") {
  if (mode === "slow") {
    writeFileSync(stateFile + ".pid", String(process.pid));
    const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    writeFileSync(stateFile + ".grandchild.pid", String(grandchild.pid));
    setInterval(() => {}, 1000);
  } else {
    const delay = Number(process.env.FAKE_PASEO_DELAY_MS || "10");
    setTimeout(() => process.stdout.write(JSON.stringify({ status: "completed" }) + "\n"), delay);
  }
} else if (args[0] === "ls") {
  const outputFile = process.env.FAKE_PASEO_LS_FILE;
  process.stdout.write(outputFile ? readFileSync(outputFile, "utf8") : "[]");
} else if (args[0] === "inspect") {
  const counterFile = stateFile + ".inspect-count";
  let count = 0;
  try {
    count = Number(readFileSync(counterFile, "utf8")) || 0;
  } catch {
    /* first inspect */
  }
  const sequence = (process.env.FAKE_PASEO_INSPECT_SEQUENCE || "running").split(",");
  const status = sequence[Math.min(count, sequence.length - 1)] || "running";
  writeFileSync(counterFile, String(count + 1));
  if (status === "running" && process.env.FAKE_PASEO_COMPLETE_FILE) {
    writeFileSync(process.env.FAKE_PASEO_COMPLETE_FILE, "# complete\n");
    writeFileSync(process.env.FAKE_PASEO_COMPLETE_FILE + ".done", "");
  }
  process.stdout.write(JSON.stringify({ Status: status }) + "\n");
} else {
  process.stderr.write("unsupported fake command\n");
  process.exitCode = 1;
}
`;
  const sourceFile = path.join(dir, "fake-paseo.mjs");
  writeFileSync(sourceFile, source, { encoding: "utf8", mode: 0o755 });
  chmodSync(sourceFile, 0o755);

  if (process.platform === "win32") {
    const cli = path.join(dir, "paseo.cmd");
    writeFileSync(cli, `@echo off\r\n"${process.execPath}" "${sourceFile}" %*\r\n`);
    return { dir, cli };
  }
  return { dir, cli: sourceFile };
}

function makeSyntheticPaseoRuntime() {
  const dir = path.join(os.tmpdir(), `transport-runtime-${process.pid}-${Date.now()}`);
  const resources = path.join(dir, "resources");
  const bin = path.join(resources, "bin");
  // This fixture deliberately exercises the Windows layout on every test host.
  const cli = path.join(bin, "paseo.cmd");
  const exe = path.join(dir, "Paseo.exe");
  const asar = path.join(resources, "app.asar");
  const runner = path.join(resources, "app.asar.unpacked", "dist", "daemon", "node-entrypoint-runner.js");
  mkdirSync(bin, { recursive: true });
  mkdirSync(path.dirname(runner), { recursive: true });
  writeFileSync(cli, "cli\n");
  writeFileSync(exe, "exe\n");
  writeFileSync(asar, "asar\n");
  writeFileSync(runner, "runner\n");
  return { dir, cli, exe, asar, runner };
}

function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (error) {
    return error && error.code === "EPERM";
  }
}

async function waitForDead(pid, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (pidAlive(pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  return !pidAlive(pid);
}

function killForCleanup(pid) {
  if (!pidAlive(pid)) return;
  try {
    if (process.platform === "win32") {
      const taskkill = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
      execFileSync(taskkill, ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    } else {
      process.kill(-Number(pid), "SIGKILL");
    }
  } catch {
    try {
      process.kill(Number(pid), "SIGKILL");
    } catch {
      /* the process may have exited during cleanup */
    }
  }
}

function runProbe(script, env, timeoutMs = 4000) {
  const probe = spawn(process.execPath, [script], {
    detached: process.platform !== "win32",
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let out = "";
  let err = "";
  probe.stdout.on("data", (d) => (out += d));
  probe.stderr.on("data", (d) => (err += d));
  const completed = new Promise((resolve) => {
    probe.on("error", (error) => resolve({ code: -1, out, err: String(error.message), probeTimedOut: false }));
    probe.on("close", (code) => resolve({ code, out, err, probeTimedOut: false }));
  });
  let timer;
  const bounded = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ code: null, out, err, probeTimedOut: true }), timeoutMs);
  });
  return Promise.race([completed, bounded]).then((result) => {
    clearTimeout(timer);
    if (result.probeTimedOut) {
      killForCleanup(probe.pid);
      probe.stdout.destroy();
      probe.stderr.destroy();
    }
    return result;
  });
}

// ---------------------------------------------------------------- runPaseo

section("runPaseo — bounded launches report timeout and kill the process tree");
{
  const fake = makeFakePaseo();
  const state = path.join(fake.dir, "run-state");
  const launchPidFile = `${state}.pid`;
  const pidFile = `${state}.grandchild.pid`;
  try {
    await withEnvironment(
      { PASEO_CLI: fake.cli, FAKE_PASEO_MODE: "fast", FAKE_PASEO_STATE: state },
      async () => {
        const normal = await T.runPaseo(["run", "fast"], { timeoutMs: 1000 });
        eq(normal.code, 0, "a launch that closes before its bound succeeds");
        check(normal.out.includes('"status":"completed"'), "the normal result still carries CLI stdout");
        eq(normal.timedOut, undefined, "a normal close has no timeout marker");
        eq(normal.reason, undefined, "a normal close has no timeout reason");

        process.env.FAKE_PASEO_MODE = "slow";
        const timed = await T.runPaseo(["run", "slow"], { timeoutMs: 1000 });
        eq(timed.timedOut, true, "a bound expiry is marked as timed out");
        eq(timed.reason, "launch_timeout", "a bound expiry names launch_timeout");
        check(existsSync(launchPidFile), "the fake launch records its pid before spawning the grandchild");
        const pidRecorded = existsSync(pidFile);
        check(pidRecorded, "the fake launch records its spawned grandchild");
        const pid = pidRecorded ? readFileSync(pidFile, "utf8").trim() : "";
        check(pidRecorded && await waitForDead(pid), "timeout termination kills the fake launch's grandchild");
      },
    );
  } finally {
    if (existsSync(pidFile)) killForCleanup(readFileSync(pidFile, "utf8").trim());
    rmSync(fake.dir, { recursive: true, force: true });
  }
}

section("runPaseo — a failed tree kill still settles through the grace path");

// A timeout whose tree kill cannot start must still settle through the grace path. Run this in a
// separate process so a regression that leaves its child pipe open is bounded and can be cleaned up
// without hanging this suite. The fake CLI writes its own pid before creating the grandchild, so the
// fixture's startup phase is observable even when a short bound fires under a cold process launch.
if (process.platform === "win32") {
  const fake = makeFakePaseo();
  const state = path.join(fake.dir, "stripped-path-state");
  const probeScript = path.join(fake.dir, "timeout-probe.mjs");
  const missingTaskkill = path.join(fake.dir, "missing-taskkill.exe");
  writeFileSync(
    probeScript,
    `import { runPaseo } from ${JSON.stringify(pathToFileURL(TEST_ROOTS.transport).href)};\n` +
      `const result = await runPaseo(["run", "slow"], { timeoutMs: 300, taskkillPath: ${JSON.stringify(missingTaskkill)} });\n` +
      `process.stdout.write(JSON.stringify(result));\n`,
  );
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "path"));
    env.PATH = path.dirname(process.execPath);
    env.PASEO_CLI = fake.cli;
    env.FAKE_PASEO_MODE = "slow";
    env.FAKE_PASEO_STATE = state;
    const probe = await runProbe(probeScript, env);
    eq(probe.probeTimedOut, false, "a stripped-PATH timeout probe settles within its outer bound");
    let result = null;
    try {
      result = JSON.parse(probe.out.trim());
    } catch {
      /* the assertions below report the missing result */
    }
    eq(result && result.timedOut, true, "a failed tree kill still carries the timeout marker");
    eq(result && result.reason, "launch_timeout", "a failed tree kill still names launch_timeout");
    eq(result && result.code, null, "the grace path resolves a failed tree kill with a null exit code");
  } finally {
    if (existsSync(`${state}.pid`)) killForCleanup(readFileSync(`${state}.pid`, "utf8").trim());
    if (existsSync(`${state}.grandchild.pid`)) killForCleanup(readFileSync(`${state}.grandchild.pid`, "utf8").trim());
    rmSync(fake.dir, { recursive: true, force: true });
  }
} else {
  check(true, "the stripped-PATH taskkill probe is Windows-specific");
}

// ---------------------------------------------------------------- parseJsonObject

section("parseJsonObject — against real CLI output");

// `paseo run --json` prints workspace chatter before the object.
{
  const o = T.parseJsonObject(fixture("run-success.txt"));
  check(!!o, "run --json parses despite the leading 'Created workspace' lines");
  eq(o && o.status, "completed", "  reads status");
  check(!!(o && /^[0-9a-f-]{36}$/.test(o.agentId)), "  reads a full agent id");
}

// `paseo inspect --json` is deeply nested. This is the shape that broke.
{
  const o = T.parseJsonObject(fixture("inspect-idle-plain.json"));
  check(!!o, "inspect --json parses");
  eq(o && o.Status, "idle", "  reads Status (the field the idle check needs)");
  check(!!(o && o.Cwd && o.Cwd.includes(":\\")), "  reads an absolute Cwd (the field recordWorktree needs)");
  check(Array.isArray(o && o.AvailableModes), "  the nested array that used to swallow the parse is present");
}

{
  const o = T.parseJsonObject(fixture("inspect-idle-worktree.json"));
  check(!!(o && /worktrees/.test(o.Cwd)), "inspect of a worktree agent yields the worktree path", o && o.Cwd);
}

// A missing agent answers with a *valid* object. Silently treating that as "not idle yet" is what
// made a deleted agent be waited on until its deadline.
{
  const o = T.parseJsonObject(fixture("inspect-missing.txt"));
  check(!!(o && o.error), "inspect of a missing agent parses as an error object, not as null");
  eq(o && o.Status, undefined, "  and carries no Status");
}

eq(T.parseJsonObject(""), null, "empty string is null");
eq(T.parseJsonObject("no json here"), null, "prose is null");
eq(T.parseJsonObject("[1,2,3]"), null, "an array is not an object");

// ---------------------------------------------------------------- fast capability and runtime foundations

section("fast capability decision table");
{
  const supported = JSON.parse(fixture("feature-claude-opus-5.json"));
  const unsupportedModel = JSON.parse(fixture("feature-claude-fable-5.json"));
  const supportedCodex = JSON.parse(fixture("feature-codex-gpt-5.6-luna.json"));
  const unsupportedProvider = JSON.parse(fixture("feature-copilot-unavailable.json"));
  const models = JSON.parse(fixture("models-claude-negative.json"));

  eq(
    FAST_ENTRY.decideFastCapability(supported, "claude", "claude-opus-5").status,
    "supported",
    "a Claude feature response with fast_mode is supported",
  );
  eq(
    FAST_ENTRY.decideFastCapability(supportedCodex, "codex", "gpt-5.6-luna").status,
    "supported",
    "a Codex feature response with fast_mode is supported",
  );
  eq(
    FAST_ENTRY.decideFastCapability(unsupportedModel, "claude", "claude-fable-5").reason,
    "fast_mode_unsupported",
    "a feature response without fast_mode is refused without asserting a model-level cause",
  );
  eq(
    FAST_ENTRY.decideFastCapability(unsupportedProvider, "copilot", "copilot").reason,
    "fast_mode_unsupported_provider",
    "a provider error is refused as a provider without Fast",
  );
  eq(
    FAST_ENTRY.decideFastCapability({ provider: "claude", error: null }, "claude", "claude-opus-5").reason,
    "fast_mode_capability_unanswerable",
    "a missing feature field is an unanswerable capability",
  );
  eq(
    FAST_ENTRY.decideFastCapability({ provider: "claude", error: "temporary model service timeout" }, "claude", "claude-opus-5").reason,
    "fast_mode_capability_unanswerable",
    "a transient error mentioning model stays unanswerable",
  );
  eq(
    FAST_ENTRY.decideFastCapability({ provider: "claude", error: "Unknown model: claude-fable-5" }, "claude", "claude-fable-5").reason,
    "fast_mode_unsupported_model",
    "an explicit unknown-model error keeps the model refusal",
  );
  eq(
    FAST_ENTRY.decideFastCapability({ provider: "claude", error: "temporary model service timeout" }, "claude", "claude-opus-5").status,
    "unknown",
    "an unanswerable error reports unknown status",
  );
  check(
    models.every((entry) => !Object.prototype.hasOwnProperty.call(entry, "features") &&
      !Object.prototype.hasOwnProperty.call(entry, "supportsFastMode")),
    "the models-listing fixture carries no capability field",
  );

  let featureCalls = 0;
  let failed = null;
  try {
    await FAST_ENTRY.probeFastCapability(
      {
        async listProviderFeatures() {
          featureCalls++;
          return unsupportedModel;
        },
      },
      { provider: "claude", model: "claude-fable-5", cwd: "C:\\probe" },
    );
  } catch (error) {
    failed = error;
  }
  eq(failed && failed.reason, "fast_mode_unsupported", "the bridge preserves the neutral unsupported reason");
  eq(featureCalls, 1, "capability is probed through the bridge connection");
}

section("resolvePaseoRuntime ??every derived runtime piece has a named refusal");
{
  const layout = makeSyntheticPaseoRuntime();
  try {
    const runtime = T.resolvePaseoRuntime({ cliPath: layout.cli, platform: "win32" });
    eq(runtime.exe, layout.exe, "runtime derives Paseo.exe from paseo.cmd");
    eq(runtime.runner, layout.runner, "runtime derives the unpacked node entrypoint runner");
    eq(runtime.cliRoot, layout.asar, "runtime derives app.asar as the CLI root");

    const missingPieces = [
      ["cli", layout.cli, "paseo_cli_missing"],
      ["exe", layout.exe, "paseo_runtime_executable_missing"],
      ["runner", layout.runner, "paseo_runtime_runner_missing"],
      ["asar", layout.asar, "paseo_runtime_cli_root_missing"],
    ];
    for (const [label, target, reason] of missingPieces) {
      const fresh = makeSyntheticPaseoRuntime();
      try {
        rmSync(
          label === "cli" ? fresh.cli : label === "exe" ? fresh.exe : label === "runner" ? fresh.runner : fresh.asar,
          { force: true },
        );
        let error = null;
        try {
          T.resolvePaseoRuntime({ cliPath: fresh.cli, platform: "win32" });
        } catch (caught) {
          error = caught;
        }
        eq(error && error.reason, reason, `${label} missing has a named runtime refusal`);
      } finally {
        rmSync(fresh.dir, { recursive: true, force: true });
      }
    }
  } finally {
    rmSync(layout.dir, { recursive: true, force: true });
  }
}

section("assertFastMode ??absent and false pass, every other present type fails");
{
  eq(T.assertFastMode(undefined).ok, true, "absent fast is legal");
  eq(T.assertFastMode(false).ok, true, "false fast is legal");
  eq(T.assertFastMode(false).enabled, false, "false remains explicitly disabled");
  eq(T.assertFastMode(true).enabled, true, "true remains enabled");
  for (const value of [null, 0, 1, "false", {}, []]) {
    eq(T.assertFastMode(value).ok, false, `present ${JSON.stringify(value)} fast is fatal`);
  }
}

// The round cap used to exist only as prose: the committee guide said "enforced by code" while
// nothing in any runner compared `--round` to anything. The validator is the one place the range
// lives, shared by the seat runner (which refuses a round above it) and the loop driver (which
// scales its judgement deadline by it), so both read the same truth.
section("assertMaxRounds — absent means 3, integers 3..10 pass, everything else fails by name");
{
  eq(T.MIN_ROUNDS, 3, "the floor is three rounds");
  eq(T.MAX_ROUNDS, 10, "the ceiling is ten rounds");
  eq(T.DEFAULT_MAX_ROUNDS, 3, "the default is the floor, so today's three-round behaviour is unchanged");
  const absent = T.assertMaxRounds(undefined, "maxRounds");
  check(absent.ok === true && absent.value === 3, "absent maxRounds is legal and reads as 3", JSON.stringify(absent));
  for (const n of [3, 4, 7, 10]) {
    const r = T.assertMaxRounds(n, "maxRounds");
    check(r.ok === true && r.value === n, `shared maxRounds validator handles ${n}`, JSON.stringify(r));
  }
  for (const [value, reason] of [
    [2, "max_rounds_out_of_range"],
    [11, "max_rounds_out_of_range"],
    [0, "max_rounds_out_of_range"],
    [-1, "max_rounds_out_of_range"],
    ["5", "max_rounds_invalid"],
    [3.5, "max_rounds_invalid"],
    [null, "max_rounds_invalid"],
    [true, "max_rounds_invalid"],
    [{}, "max_rounds_invalid"],
    [[], "max_rounds_invalid"],
    [NaN, "max_rounds_invalid"],
  ]) {
    const r = T.assertMaxRounds(value, "maxRounds");
    eq(r.ok, false, `shared maxRounds validator handles ${JSON.stringify(value) ?? String(value)}`);
    eq(r.reason, reason, `  and names it ${reason}`);
    check(
      typeof r.detail === "string" && /maxRounds must be an integer from 3 to 10/.test(r.detail),
      "  with the range in the detail",
      r.detail,
    );
  }
}

section("fast workspace parity ??explicit, caller-scoped, and new worktree branches");
{
  let existingCalls = 0;
  let builtOptions = null;
  const resolveExisting = async (_client, id) => {
    existingCalls++;
    return { id, cwd: `C:\\existing\\${id}` };
  };
  const buildSource = (options) => {
    builtOptions = options;
    return { captured: true, ...options };
  };
  let lastCreate = null;
  const fakeClient = {
    async createWorkspace(request) {
      lastCreate = request;
      return { workspace: { id: "wks-new", workspaceDirectory: "C:\\new" }, source: request.source };
    },
  };
  const helpers = { resolveExistingRunWorkspace: resolveExisting, buildWorkspaceSource: buildSource };

  const explicit = await FAST_ENTRY.resolveRunWorkspace(
    fakeClient,
    { workspace: "wks-explicit" },
    "C:\\caller",
    { env: { PASEO_AGENT_ID: "agent-caller" }, ...helpers },
  );
  eq(explicit.id, "wks-explicit", "explicit workspace id is reused");
  eq(explicit.cwd, "C:\\existing\\wks-explicit", "explicit workspace uses the CLI helper's cwd");
  eq(explicit.callerAgentId, "agent-caller", "explicit workspace retains callerAgentId for createAgent");

  const caller = await FAST_ENTRY.resolveRunWorkspace(
    fakeClient,
    {},
    "C:\\caller",
    { env: { PASEO_AGENT_ID: "agent-caller" }, ...helpers },
  );
  eq(caller.cwd, "C:\\caller", "caller-scoped branch keeps the caller cwd");
  eq(caller.callerAgentId, "agent-caller", "caller-scoped branch carries callerAgentId");

  const ambient = await FAST_ENTRY.resolveRunWorkspace(
    fakeClient,
    {},
    "C:\\caller",
    { env: { PASEO_WORKSPACE_ID: "wks-ambient" }, callerAgentId: "agent-caller", ...helpers },
  );
  eq(ambient.id, "wks-ambient", "ambient workspace id follows the CLI precedence");
  eq(ambient.callerAgentId, "agent-caller", "ambient workspace retains callerAgentId for createAgent");
  eq(existingCalls, 2, "both existing-workspace branches reuse the exported resolver");

  const created = await FAST_ENTRY.resolveRunWorkspace(
    fakeClient,
    { newWorkspace: "worktree", worktreeSlug: "r003-t001", newBranch: "r003-t001" },
    "C:\\caller",
    { env: { PASEO_AGENT_ID: "agent-caller" }, ...helpers },
  );
  eq(created.id, "wks-new", "new workspace branch returns the daemon workspace id");
  eq(created.created, true, "new workspace branch marks cleanup ownership");
  eq(builtOptions.isolation, "worktree", "worktree isolation reaches buildWorkspaceSource");
  eq(builtOptions.worktreeSlug, "r003-t001", "worktree slug reaches buildWorkspaceSource");
  eq(builtOptions.newBranch, "r003-t001", "new branch reaches buildWorkspaceSource");
  eq(created.callerAgentId, "agent-caller", "new worktree workspace retains callerAgentId for createAgent");

  // The sidebar title of a created workspace rides the payload as `workspaceTitle` and reaches the
  // daemon exactly as `paseo workspace create --title` sends it — beside the source, never in it.
  check(
    lastCreate && !Object.prototype.hasOwnProperty.call(lastCreate, "title"),
    "a launch without workspaceTitle creates the workspace untitled",
  );
  const titled = await FAST_ENTRY.resolveRunWorkspace(
    fakeClient,
    { newWorkspace: "worktree", worktreeSlug: "r003-t001", newBranch: "r003-t001", workspaceTitle: " t001 - run 003 " },
    "C:\\caller",
    { env: { PASEO_AGENT_ID: "agent-caller" }, ...helpers },
  );
  eq(titled.id, "wks-new", "a titled launch still returns the daemon workspace id");
  eq(lastCreate && lastCreate.title, "t001 - run 003", "workspaceTitle reaches createWorkspace as the workspace title, trimmed");
  check(lastCreate && lastCreate.source && lastCreate.source.captured === true, "and the source is still the CLI helper's");
}

// ---------------------------------------------------------------- readAgentState

section("readAgentState — the three ways a status can be absent");
{
  eq(T.readAgentState(fixture("inspect-idle-plain.json")).status, "idle", "a live agent reports its status");
  eq(T.readAgentState(fixture("inspect-idle-plain.json")).error, null, "  with no error");
  const missing = T.readAgentState(fixture("inspect-missing.txt"));
  eq(missing.status, null, "a missing agent has no status");
  eq(missing.error, "INSPECT_FAILED", "  and names why");
  eq(T.readAgentState("").error, "unparsable", "unparsable output is distinguished from an error object");
  eq(T.readAgentState('{"Name":"x"}').error, "no_status", "an object without Status is distinguished too");
}

// ---------------------------------------------------------------- inspectAgent

// Measured on Paseo 0.5.1: a failing `paseo inspect` prints its JSON error object to stderr, exits
// 1, and leaves stdout empty. Reading stdout alone turned `INSPECT_FAILED` into `unparsable` —
// liveness still fenced the agent, but could not say why, and `recordWorktree` silently wrote no
// marker. The stub here is the real captured pair of streams.
section("inspectAgent — reads whichever stream carried the document");
{
  const stub = (out, err) => async () => ({ code: out ? 0 : 1, out, err });
  const live = fixture("inspect-idle-plain.json");
  const errText = fixture("inspect-missing.txt");

  eq(await T.inspectAgent("id", { run: stub(live, "") }), live, "a healthy inspect is read from stdout");
  eq(await T.inspectAgent("id", { run: stub("", errText) }), errText, "a failed inspect is read from stderr");
  eq(
    T.readAgentState(await T.inspectAgent("id", { run: stub("", errText) })).error,
    "INSPECT_FAILED",
    "  so the reason survives instead of degrading to unparsable",
  );
  eq(await T.inspectAgent("id", { run: stub("", "") }), "", "both streams empty stays empty");
  eq(
    await T.inspectAgent("id", { run: stub("   \n", errText) }),
    errText,
    "whitespace-only stdout is not a document",
  );
}

// ---------------------------------------------------------------- staggerSameProvider

// A provider CLI keeps one state database per home, and two of its processes starting together
// corrupt it — Codex answered `disk I/O error` and the second worker never started. The skill said
// the runner staggered same-provider spawns; it did not, and an orchestrator running two
// implementers in parallel had to do it by hand after reading that it was already handled.
section("staggerSameProvider - same provider, never the same instant");
{
  const marks = path.join(TEST_ROOTS.committeeHome, "spawn-marks");
  rmSync(marks, { recursive: true, force: true });
  const ms = 300;

  eq(await T.staggerSameProvider("codex", { ms }), 0, "the first spawn of a provider never waits");
  const second = await T.staggerSameProvider("codex", { ms });
  check(second > 0 && second <= ms, "an immediate second waits out the remainder");
  eq(await T.staggerSameProvider("claude", { ms }), 0, "a different provider is unaffected");
  await new Promise((r) => setTimeout(r, ms + 50));
  eq(await T.staggerSameProvider("codex", { ms }), 0, "past the window there is nothing to wait for");

  // The stagger is a courtesy; it must never be a reason a spawn does not happen.
  eq(await T.staggerSameProvider("", { ms }), 0, "no provider is a no-op");
  eq(await T.staggerSameProvider("codex", { ms: 0 }), 0, "zero disables it");
  eq(await T.staggerSameProvider("codex/gpt-5.6-luna", { ms }), 0, "a slashed provider name is its own mark");
  rmSync(marks, { recursive: true, force: true });
}

// ---------------------------------------------------------------- parseJsonArray

section("parseJsonArray");
{
  eq(T.parseJsonArray(fixture("ls-empty.json")).length, 0, "an empty agent list is an empty array, not null");
  const one = T.parseJsonArray(fixture("ls-one.json"));
  eq(one.length, 1, "a one-agent list parses");
  check(!!(one[0] && /^[0-9a-f-]{36}$/.test(one[0].id)), "  entries carry a full agent id (label recovery matches on this)");
  eq(T.parseJsonArray("not json"), null, "garbage is null, not an empty array");
}


// ---------------------------------------------------------------- argument safety

section("assertShellSafe");
{
  const cli = "C:\\Program Files\\Paseo\\paseo.cmd";
  eq(T.assertShellSafe(cli, ["run", "--title", "Committee j001 C1"]).ok, true, "an ordinary vector passes");
  eq(T.assertShellSafe(cli, ["run", "a\nb"]).reason, "argument_contains_newline", "a newline is rejected");
  eq(T.assertShellSafe(cli, ["run", "a\rb"]).reason, "argument_contains_newline", "a carriage return is rejected");
  const pct = T.assertShellSafe(cli, ["run", "C:\\x%TEMP%\\y"]);
  if (process.platform === "win32") {
    eq(pct.reason, "argument_contains_percent", "a percent pair is rejected on Windows");

    // Both refusal fixtures are derived from the ceiling, never hard-coded. They were sized for a
    // 2000-character ceiling once; raising the constant past their fixed length would have turned
    // them into assertions that can never fail, which is the quiet way a guard stops guarding.
    const OVER = T.MAX_COMMAND_LINE + 100;
    eq(
      T.assertShellSafe(cli, ["run", "x".repeat(OVER)]).reason,
      "command_line_too_long",
      "an over-long line is rejected",
    );
    // The ceiling is measured on the *quoted* form, and quoting can add more than its two quotes:
    // winQuote doubles a trailing backslash run so the closing quote is not escaped by it. That is
    // the real inflation, and a directory path — `--cwd C:\...\run-014\` — is where it shows up.
    // Both shapes are asserted, because comparing them is what proves escaping happened; measuring
    // one path alone would pass against a winQuote that had stopped escaping entirely.
    const HEAVY = "C:\\a\\b\\c\\d\\e\\f\\g\\h\\i\\j\\k\\l\\m\\n\\o\\p\\q\\r\\s\\t";
    const HEAVY_DIR = `${HEAVY}\\`;
    eq(T.winQuote(HEAVY).length - HEAVY.length, 2, "an ordinary path grows by exactly its two quotes");
    eq(
      T.winQuote(HEAVY_DIR).length - HEAVY_DIR.length,
      3,
      "a trailing backslash is doubled, so the same path costs one more",
    );
    const quotedWidth = T.winQuote(HEAVY_DIR).length + 1; // + the joining space
    const many = Array.from({ length: Math.ceil(OVER / quotedWidth) }, () => HEAVY_DIR);
    eq(T.assertShellSafe(cli, many).reason, "command_line_too_long", "many quoted paths trip the ceiling");

    // The refusals above pass for a ceiling of any size, including one accidentally set to zero.
    // This is the case that pins the ceiling from below: a vector just under it must be accepted,
    // so the constant has to be a real budget rather than merely a small number.
    const fixed = T.winQuote(cli).length + 1 + T.winQuote("run").length + 1;
    const room = T.MAX_COMMAND_LINE - fixed - 2; // - 2 for the payload's own quotes
    // Checked rather than assumed: a ceiling too small to hold even `paseo.cmd run <one argument>`
    // must report that as a named failure, not throw out of String.repeat and abandon the rest of
    // the suite.
    check(room > 0, `the ceiling has room for a minimal vector (${T.MAX_COMMAND_LINE} vs ${fixed + 2} of overhead)`);
    if (room > 0) {
      const justUnder = "x".repeat(room);
      const underLine = [T.winQuote(cli), T.winQuote("run"), T.winQuote(justUnder)].join(" ");
      eq(underLine.length, T.MAX_COMMAND_LINE, "fixture sits exactly on the ceiling");
      eq(T.assertShellSafe(cli, ["run", justUnder]).ok, true, "a vector exactly on the ceiling is accepted");
      eq(
        T.assertShellSafe(cli, ["run", `${justUnder}x`]).reason,
        "command_line_too_long",
        "one character over the ceiling is refused",
      );
    }
  } else {
    eq(pct.ok, true, "a percent is allowed off Windows, where it is not a metacharacter");
  }
}

// ---------------------------------------------------------------- the surviving CLI vectors

// Launches left the command line — every runner now goes through the payload-file bridge — so the
// ceiling and the '%' ban no longer stand in front of a prompt. They still stand in front of every
// vector that DOES cross cmd.exe: inspect, archive, workspace ls/archive, and the label-ANDed
// `ls -g` probes, all of which carry machine-generated ids plus operator-chosen project names.
// This section keeps the ceiling non-vacuous by measuring the longest realistic surviving vector
// against it, so the guard cannot quietly become an assertion about vectors nobody sends.
section("the ceiling still guards the surviving CLI vectors — inspect, ls, archive, workspace");
if (process.platform === "win32") {
  const cli = String.raw`C:\Users\Someone\AppData\Local\Programs\Paseo\resources\bin\paseo.cmd`;
  const agentId = "6a0a317e-fa37-40a4-a58d-7c3bd7562f61";
  const longProject = "a-rather-long-operator-chosen-project-name-with-forty-plus-chars";
  const vectors = [
    ["inspect", ["inspect", agentId, "--json"]],
    ["agent archive", ["archive", agentId, "--force", "--json"]],
    ["workspace ls", ["workspace", "ls", "--json"]],
    ["workspace archive", ["workspace", "archive", "wks_0e3b5d1b8a1e4980"]],
    [
      "label probe",
      ["ls", "-g", "--label", `project=${longProject}`, "--label", "run=r014", "--label", "role=implementer", "--label", "task=t007", "--label", "attempt=3", "--json"],
    ],
    [
      "seat label probe",
      ["ls", "-g", "--label", `repo=${longProject}`, "--label", "judgement=j003", "--label", "round=3", "--label", "seat=c2", "--label", `nonce=${Date.now().toString(36)}-99999-${agentId}`, "--json"],
    ],
  ];
  let longest = 0;
  for (const [label, args] of vectors) {
    const verdict = T.assertShellSafe(cli, args);
    check(verdict.ok, `surviving vector passes the guard: ${label}`, verdict.reason || "");
    const length = [T.winQuote(cli), ...args.map(T.winQuote)].join(" ").length;
    if (length > longest) longest = length;
  }
  check(
    longest <= T.MAX_COMMAND_LINE,
    `the longest surviving vector fits the ceiling with room (${longest}/${T.MAX_COMMAND_LINE})`,
  );
  // The '%' ban still bites here: a '%' in an operator-chosen project name reaches the label
  // probes, which is why isPathShellSafe still gates every runner's directory arguments.
  eq(
    T.assertShellSafe(cli, ["ls", "-g", "--label", "project=x%TEMP%y", "--json"]).reason,
    "argument_contains_percent",
    "a percent in a project label is still refused where it still crosses cmd.exe",
  );
} else {
  check(true, "the surviving-vector ceiling measurement is Windows-specific");
}

// ---------------------------------------------------------------- the ceiling's upper bound

/// The section above pins the ceiling from BELOW: a vector exactly on it must be accepted, so the
// constant cannot be a merely small number. Nothing pinned it from ABOVE, and that left this
// branch's own thesis unguarded — MAX_COMMAND_LINE could be set to 7920, or to cmd.exe's documented
// 8191, and every suite stayed green, exit 0. The next person reasoning from 8191 — the exact
// mistake the ceiling was rewritten to correct — would reintroduce it with a passing suite, and the
// result is worse than the original bug: launches between the real wall and 8191 would be admitted
// and die at exit 255 "The input line is too long", destroying the named command_line_too_long the
// ceiling exists to buy. Until this section existed, the measured wall lived only in a comment.
//
// The wall is DERIVED here, from the shims that cause it, and the derivation is then checked against
// the one number that came from execution. Two expansions sit between the string assertShellSafe
// counts and the line cmd.exe breaks on, so the wall is not 8191:
//
//   * `shell: true` runs `cmd.exe /d /s /c "<line>"`, a fixed cost that applies to every launch;
//   * the Windows CLI is a .cmd whose last line re-expands `%*`, so the `"<cli>" ` prefix counted
//     here is replaced by a longer one naming Paseo.exe, the node entrypoint runner and the CLI
//     entry. That expanded line is the binding one.
//
// The resources directory appears three times in the expanded prefix and the CLI path once in what
// is counted here, which is where "the wall falls 2 characters per character of install depth" comes
// from — read below rather than asserted. MAX_PATH caps any Windows path at 260, so the deepest CLI
// a resolver can ever return gives the worst-case wall: the number every ceiling must stand below on
// every machine, not just on the one the measurement was taken on.
//
// BOTH RESOLVER CANDIDATES. resolvePaseo returns one of two paths on win32, and the previous version
// of this section derived the worst case of only the first. The second — `~/.local/bin\paseo.cmd` —
// is a forwarding shim whose last line is `call "<bundled>" %*`, so it adds a stage: what
// assertShellSafe counts is the SHORT fallback path while the line that breaks still carries the
// bundled install's long expansion. Both effects push the same way, and 7529 was therefore the worst
// case of one shim rather than of the resolver. The transport already recorded that this shim puts
// the wall at 7887 on the measured install; its MAX_PATH shape was never derived at all.
section("MAX_COMMAND_LINE stands below the worst case of the wall it was measured against");
{
  const CMD_LINE_LIMIT = 8191; // cmd.exe's documented limit, which applies to the EXPANDED line
  const MAX_PATH = 260;
  // The install the wall was measured on, and the shims' last lines as installed at
  // resources/bin/paseo.cmd and ~/.local/bin/paseo.cmd. Spelled out so the expansion is read, not
  // described.
  const MEASURED_CLI = String.raw`C:\Users\Lua\AppData\Local\Programs\Paseo\resources\bin\paseo.cmd`;
  const MEASURED_FALLBACK = String.raw`C:\Users\Lua\.local\bin\paseo.cmd`;
  const MEASURED_WALL = 7919; // the one number here that came from execution, not from arithmetic
  const FALLBACK_WALL = 7887; // the same wall reached through the forwarding shim

  const expandedPrefix = (cli) => {
    const resources = `${cli.slice(0, cli.lastIndexOf("\\"))}\\..`;
    return (
      `"${resources}\\..\\Paseo.exe" --disable-warning=DEP0040 ` +
      `"${resources}\\app.asar.unpacked\\dist\\daemon\\node-entrypoint-runner.js" node-script ` +
      `"${resources}\\app.asar\\node_modules\\@getpaseo\\cli\\dist\\index.js" `
    );
  };
  // The forwarding shim's own last line. It does not reach the CLI itself: it re-expands `%*` into
  // `call "<bundled>" …`, and the bundled shim then expands that into the prefix above.
  const callPrefix = (bundled) => `call ${T.winQuote(bundled)} `;
  // assertShellSafe counts `"<cli>" ` where the binding batch line carries expandedPrefix(bundled).
  const countedPrefix = (cli) => `${T.winQuote(cli)} `;
  const wallFor = (bundled, resolved = bundled) =>
    CMD_LINE_LIMIT - expandedPrefix(bundled).length + countedPrefix(resolved).length;

  // Both resolver candidates still exist and still have the shapes derived here. Without this the
  // derivation could go on describing an installation layout the resolver stopped returning.
  const transportSource = readFileSync(TEST_ROOTS.transport, "utf8");
  check(
    /"Programs", "Paseo", "resources", "bin", "paseo\.cmd"/.test(transportSource),
    "resolvePaseo still returns the bundled resources/bin shim on win32",
  );
  check(
    /homedir\(\), "\.local", "bin", "paseo\.cmd"/.test(transportSource),
    "and still falls back to the ~/.local/bin forwarding shim",
  );

  eq(
    wallFor(MEASURED_CLI),
    MEASURED_WALL,
    "the bundled shim's expansion reproduces the wall that was measured by execution",
  );
  eq(
    wallFor(MEASURED_CLI, MEASURED_FALLBACK),
    FALLBACK_WALL,
    "and the forwarding shim reproduces the lower wall the transport records for it",
  );

  // Which stage binds is derived, not assumed. Three lines exist at once — the one assertShellSafe
  // counts, wrapped by cmd.exe; the forwarding shim's `call` line; and the bundled shim's expansion
  // — and each is subject to the same 8191. The last is binding only while it is the longest, and
  // that has to stay true at MAX_PATH as well as on this install, or every figure below is derived
  // from the wrong line.
  const SHELL_WRAPPER = `cmd.exe /d /s /c ""`.length + 20; // `shell: true`, a fixed +39
  eq(SHELL_WRAPPER, 39, "the shell:true wrapper costs the fixed 39 characters the transport names");

  const TAIL = String.raw`\resources\bin\paseo.cmd`;
  const deepestCli = `C:\\${"d".repeat(MAX_PATH - TAIL.length - 3)}${TAIL}`;
  eq(deepestCli.length, MAX_PATH, "the worst case is a CLI path at the full MAX_PATH length");
  // The shortest path any resolver can return for the forwarding shim: a bare drive root plus the
  // literal tail resolvePaseo appends to homedir(). This is a BOUND, not a prediction — a real home
  // directory is longer, and every character of it raises the wall. The worst case has to be derived
  // from the bound, because the ceiling has to hold on a machine nobody has measured.
  const FALLBACK_TAIL = String.raw`\.local\bin\paseo.cmd`;
  const shortestFallback = `C:${FALLBACK_TAIL}`;

  for (const [label, bundled] of [["as measured", MEASURED_CLI], ["at MAX_PATH", deepestCli]]) {
    check(
      callPrefix(bundled).length < expandedPrefix(bundled).length,
      `${label}: the forwarding shim's call line is shorter than the expansion it feeds ` +
        `(${callPrefix(bundled).length} < ${expandedPrefix(bundled).length}), so the expansion is the binding line`,
    );
    check(
      SHELL_WRAPPER + countedPrefix(shortestFallback).length < expandedPrefix(bundled).length,
      `${label}: and so is the wrapped line assertShellSafe counts ` +
        `(${SHELL_WRAPPER + countedPrefix(shortestFallback).length} < ${expandedPrefix(bundled).length})`,
    );
  }

  const worstDirect = wallFor(deepestCli);
  const worstFallback = wallFor(deepestCli, shortestFallback);
  check(
    worstDirect < MEASURED_WALL,
    `a deeper install lowers the wall (${worstDirect} at MAX_PATH vs ${MEASURED_WALL} as measured)`,
  );
  check(
    worstFallback < worstDirect,
    `and reaching that install through the forwarding shim lowers it further (${worstFallback} vs ${worstDirect}), ` +
      "because the short path is what gets counted and the long one is what runs",
  );
  const worstCaseWall = Math.min(worstDirect, worstFallback);

  check(
    T.MAX_COMMAND_LINE < worstCaseWall,
    `the ceiling stands below the worst case of BOTH shims (${T.MAX_COMMAND_LINE} < ${worstCaseWall})`,
  );
  check(
    T.MAX_COMMAND_LINE < FALLBACK_WALL && T.MAX_COMMAND_LINE < MEASURED_WALL,
    `and below both walls as they were measured (${T.MAX_COMMAND_LINE} < ${FALLBACK_WALL} < ${MEASURED_WALL})`,
  );

  // The transport carries these figures in prose. If the derivation here and the reasoning there
  // ever disagree, one of them is wrong and neither will say so on its own.
  //
  // ANCHORED to the sentences that make the claims. The previous version asked whether the strings
  // "340" and "68" appeared ANYWHERE in a 600-line file, which two digit strings will do for reasons
  // having nothing to do with the derivation. Proven: rewriting the derivation to read
  // "8191 − 512 + 96 = 7919" — arithmetic nonsense — while leaving the digits alive in an unrelated
  // note above it printed both prose checks as OK.
  const expandedLen = expandedPrefix(MEASURED_CLI).length;
  const countedLen = countedPrefix(MEASURED_CLI).length;
  const MINUS = "[-\u2212]";
  const named = (pattern, label) => check(new RegExp(pattern).test(transportSource), label);
  named(`=\\s*${MEASURED_WALL}\\b`, `the transport still names ${MEASURED_WALL} as the wall its ceiling stands back from`);
  named(
    `\\(${countedLen} chars\\)[^\\n]*${expandedLen}-character prefix`,
    `  and still names the ${expandedLen}-character expansion of the ${countedLen}-character prefix, in the sentence that claims it`,
  );
  named(
    `8191\\s*${MINUS}\\s*${expandedLen}\\s*\\+\\s*${countedLen}\\s*=\\s*${MEASURED_WALL}`,
    "  and still shows the subtraction that produces it, with all three numbers in it",
  );
  named(`\\b${FALLBACK_WALL}\\b`, `  and still names ${FALLBACK_WALL} for the forwarding shim`);
  named(`\\b${worstCaseWall}\\b`, `  and still names ${worstCaseWall} as the worst case both shims have to clear`);
}


section("launchFastAgent ??the prompt travels only in the payload file");
{
  const dir = path.join(os.tmpdir(), `fast-launch-test-${process.pid}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  const prompt = "secret prompt with spaces and % metacharacters";
  const runtime = { exe: "C:\\Paseo\\Paseo.exe", runner: "C:\\Paseo\\runner.js", asar: "C:\\Paseo\\app.asar" };
  let vector = null;
  let payload = null;
  const fakeSpawn = (_exe, args, options) => {
    vector = { args, options };
    payload = JSON.parse(readFileSync(args[3], "utf8"));
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    queueMicrotask(() => {
      child.stdout.emit(
        "data",
        JSON.stringify({
          agentId: "fast-test-agent",
          status: "running",
          provider: "codex",
          cwd: "C:\\probe",
          title: "Fast test",
        }),
      );
      child.emit("close", 0);
    });
    return child;
  };
  try {
    const result = await FAST_LAUNCH.launchFastAgent(
      {
        fast: true,
        provider: "codex",
        model: "gpt-5.6-luna",
        cwd: "C:\\probe",
        prompt,
        title: "Fast test",
      },
      {
        resolveRuntime: () => runtime,
        entryPath: "C:\\committee\\fast-launch-entry.mjs",
        payloadDirectory: dir,
        spawn: fakeSpawn,
      },
    );
    check(!!vector, "fast launcher invokes a child");
    eq(vector && vector.args[0], runtime.runner, "the bridge receives Paseo's node entrypoint runner");
    eq(vector && vector.args[1], "node-script", "the bridge uses node-script mode");
    eq(vector && vector.options.shell, false, "fast bridge spawn never uses a shell");
    eq(vector && vector.options.env?.ELECTRON_RUN_AS_NODE, "1", "the bridge enables Electron's Node mode");
    check(vector && !vector.args.includes(prompt), "the prompt is absent from spawn argv");
    eq(payload && payload.initialPrompt, prompt, "the payload file carries the complete prompt");
    eq(result.agentId, "fast-test-agent", "the launcher parses the bridge result");
    eq(existsSync(path.join(dir, "payload.json")), false, "the payload is removed after the bridge closes");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

section("shared bridge failure marker round-trips a named refusal");
{
  const refusalMarker = `${FAST_LAUNCH.FAST_LAUNCH_ERROR}\tfast_mode_unsupported\tcapability refused for this pair\n`;
  const parsedMarker = FAST_LAUNCH.parseBridgeFailure(refusalMarker);
  eq(parsedMarker && parsedMarker.reason, "fast_mode_unsupported", "the shared marker parses a named refusal");
  eq(parsedMarker && parsedMarker.message, "capability refused for this pair", "the refusal message survives parsing");

  const dir = path.join(os.tmpdir(), `fast-launch-refusal-${process.pid}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  const refusalSpawn = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    queueMicrotask(() => {
      child.stderr.emit("data", refusalMarker);
      child.emit("close", 1);
    });
    return child;
  };
  let refusalError = null;
  try {
    await FAST_LAUNCH.launchFastAgent(
      { fast: true, provider: "claude", model: "claude-fable-5", cwd: "C:\\probe", prompt: "refuse" },
      {
        resolveRuntime: () => ({ exe: "C:\\Paseo\\Paseo.exe", runner: "C:\\Paseo\\runner.js", asar: "C:\\Paseo\\app.asar" }),
        entryPath: "C:\\committee\\fast-launch-entry.mjs",
        payloadDirectory: dir,
        spawn: refusalSpawn,
      },
    );
  } catch (caught) {
    refusalError = caught;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  eq(refusalError && refusalError.reason, "fast_mode_unsupported", "launcher preserves the parsed named refusal end-to-end");
}

section("bridge failure marker survives a multiline pretty-printed daemon rejection");
{
  // The field defect this pins down: the daemon rejected with an Error whose message was
  // JSON.stringify(issues, null, 2) — first line exactly "[" — and the line-oriented marker
  // truncated the whole rejection to that one character, with cause null. The codec JSON-encodes
  // the message onto one line and the launcher attaches the untruncated stderr as the cause, so
  // no future framing bug can destroy the rejection again.
  const pretty = JSON.stringify(
    [{ code: "invalid_feature", path: ["featureValues", "fast_mode"], message: "Fast mode launches are rejected: the account has no usage credits" }],
    null,
    2,
  );
  const encoded = PROTOCOL.encodeBridgeFailure("fast_creation_rejected", pretty);
  check(/^[^\n]*\n$/.test(encoded), "the encoded marker is exactly one line");
  const decoded = FAST_LAUNCH.parseBridgeFailure(encoded);
  eq(decoded && decoded.reason, "fast_creation_rejected", "the multiline rejection keeps its named reason");
  eq(decoded && decoded.message, pretty, "the full pretty-printed rejection survives the wire, brackets and newlines intact");

  // Mixed-deploy degradation: an old-format marker (raw message, embedded newlines) still parses
  // to its first line rather than to nothing.
  const oldFormat = `${FAST_LAUNCH.FAST_LAUNCH_ERROR}\tfast_creation_rejected\t${pretty}\n`;
  const oldDecoded = FAST_LAUNCH.parseBridgeFailure(oldFormat);
  eq(oldDecoded && oldDecoded.reason, "fast_creation_rejected", "an old-format multiline marker still yields its reason");
  eq(oldDecoded && oldDecoded.message, "[", "and degrades to the first line, exactly today's behavior");

  const dir = path.join(os.tmpdir(), `bridge-multiline-${process.pid}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  const rejectionSpawn = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    queueMicrotask(() => {
      child.stderr.emit("data", encoded);
      child.emit("close", 1);
    });
    return child;
  };
  let caught = null;
  try {
    await FAST_LAUNCH.launchFastAgent(
      { fast: false, provider: "claude", model: "claude-opus-5", cwd: "C:\\probe", prompt: "reject" },
      {
        resolveRuntime: () => ({ exe: "C:\\Paseo\\Paseo.exe", runner: "C:\\Paseo\\runner.js", asar: "C:\\Paseo\\app.asar" }),
        entryPath: "C:\\committee\\fast-launch-entry.mjs",
        payloadDirectory: dir,
        spawn: rejectionSpawn,
      },
    );
  } catch (error) {
    caught = error;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  eq(caught && caught.reason, "fast_creation_rejected", "the end-to-end launch failure keeps the named reason");
  eq(caught && caught.message, pretty, "FastLaunchError.message carries the entire rejection, not '['");
  check(!!(caught && caught.cause && String(caught.cause.message || caught.cause).includes("no usage credits")),
    "the untruncated stderr is attached as the cause");
}

section("the real entry writes the encoded marker format on its own stderr");
{
  // The codec tests above feed the marker through stubs. This drives the shipped entry file as a
  // real direct-entry child process — the exact write that once truncated a rejection to "[" — and
  // proves the third field is JSON-encoded on the wire itself.
  const entryFile = path.join(HERE, "..", "lib", "fast-launch-entry.mjs");
  const missingPayload = path.join(os.tmpdir(), `definitely-missing-${process.pid}-${Date.now()}.json`);
  const probe = spawn(process.execPath, [entryFile, missingPayload], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let err = "";
  probe.stderr.on("data", (d) => (err += d));
  const code = await new Promise((resolve) => probe.on("close", resolve));
  eq(code, 1, "the direct entry exits 1 on a named failure");
  const line = err.split("\n").find((candidate) => candidate.startsWith(FAST_LAUNCH.FAST_LAUNCH_ERROR)) || "";
  const field = line.split("\t")[2] || "";
  check(field.startsWith('"'), "the entry's own stderr write carries a JSON-encoded message field", line.slice(0, 120));
  const parsed = FAST_LAUNCH.parseBridgeFailure(err);
  eq(parsed && parsed.reason, "fast_payload_missing", "the real write round-trips its named reason");
  check(!!(parsed && parsed.message.includes(missingPayload)), "and its full message");
}

section("errorMessage serializes a structured non-Error rejection instead of [object Object]");
{
  let structured = null;
  const client = {
    async createWorkspace() {
      return { workspace: { id: "wks-x", workspaceDirectory: "C:\\x" } };
    },
    async createAgent() {
      // Some transports reject with a plain object, not an Error.
      throw { code: "REJECTED", issues: [{ message: "no usage credits" }] }; // eslint-disable-line no-throw-literal
    },
    async archiveWorkspace() {},
    async close() {},
  };
  try {
    await FAST_ENTRY.createFastAgent(
      { fast: false, provider: "claude", cwd: "C:\\caller", initialPrompt: "x", newWorkspace: "worktree", envForWorkspace: {} },
      {
        client,
        internals: {
          resolveExistingRunWorkspace: async () => null,
          buildWorkspaceSource: () => ({ kind: "directory", path: "C:\\caller" }),
        },
      },
    );
  } catch (error) {
    structured = error;
  }
  eq(structured && structured.reason, "fast_creation_rejected", "a structured rejection keeps the named reason");
  check(!!(structured && structured.message.includes("no usage credits")), "and its content survives serialization", structured && structured.message);
  check(!!(structured && !structured.message.includes("[object Object]")), "with no [object Object] in it");
}

section("fast-off launches through the bridge — the fast_mode_not_requested gate is gone");
{
  // The bridge is now the only launch path. A fast:false launch must ride it rather than be
  // refused by it; what remains of the old gate is the boolean requirement on the flag itself.
  const dir = path.join(os.tmpdir(), `bridge-fast-off-${process.pid}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  let payload = null;
  const offSpawn = (_exe, args) => {
    payload = JSON.parse(readFileSync(args[3], "utf8"));
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    queueMicrotask(() => {
      child.stdout.emit(
        "data",
        JSON.stringify({ agentId: "ordinary-agent", status: "running", provider: "claude", cwd: "C:\\probe", title: "Off" }),
      );
      child.emit("close", 0);
    });
    return child;
  };
  try {
    const result = await FAST_LAUNCH.launchFastAgent(
      { fast: false, provider: "claude", model: "claude-opus-5", cwd: "C:\\probe", prompt: "off" },
      {
        resolveRuntime: () => ({ exe: "C:\\Paseo\\Paseo.exe", runner: "C:\\Paseo\\runner.js", asar: "C:\\Paseo\\app.asar" }),
        entryPath: "C:\\committee\\fast-launch-entry.mjs",
        payloadDirectory: dir,
        spawn: offSpawn,
      },
    );
    eq(result.agentId, "ordinary-agent", "a fast-off launch goes through the bridge");
    eq(payload && payload.fast, false, "the payload records fast as explicitly off");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  let flagError = null;
  let runtimeCalls = 0;
  try {
    await FAST_LAUNCH.launchFastAgent(
      { provider: "claude", model: "claude-opus-5", cwd: "C:\\probe", prompt: "no flag" },
      { resolveRuntime: () => { runtimeCalls++; throw new Error("must not resolve"); } },
    );
  } catch (caught) {
    flagError = caught;
  }
  eq(flagError && flagError.reason, "fast_payload_invalid", "a launch without a boolean fast flag is refused by name");
  eq(runtimeCalls, 0, "the flag is validated before the runtime is resolved");
}

section("createFastAgent — a fast-off create skips the probe and carries no fast feature");
{
  // The probe answers only "does this provider/model list fast_mode". Left unconditional it would
  // refuse every non-fast launch on a model without the feature — including the operator's own
  // primary configuration — so a fast-off create must never ask, and must create successfully on a
  // feature list that has no fast_mode in it.
  let featureCalls = 0;
  let createOptions = null;
  const offClient = {
    async listProviderFeatures() {
      featureCalls++;
      return { provider: "claude", features: [], error: null };
    },
    async createWorkspace() {
      return { workspace: { id: "wks-off", workspaceDirectory: "C:\\off" } };
    },
    async createAgent(options) {
      createOptions = options;
      return { id: "agent-off", status: "running", provider: options.provider, cwd: options.cwd, title: "Off" };
    },
    async close() {},
  };
  const result = await FAST_ENTRY.createFastAgent(
    {
      fast: false,
      provider: "claude",
      cwd: "C:\\caller",
      initialPrompt: "create this ordinarily",
      newWorkspace: "worktree",
      worktreeSlug: "r001-t001",
      envForWorkspace: {},
    },
    {
      client: offClient,
      internals: {
        resolveExistingRunWorkspace: async () => ({ id: "unused", cwd: "C:\\unused" }),
        buildWorkspaceSource: () => ({ kind: "directory", path: "C:\\caller" }),
      },
    },
  );
  eq(featureCalls, 0, "a fast-off create never calls listProviderFeatures — no fast_mode gate on ordinary launches");
  check(createOptions && !("featureValues" in createOptions), "a fast-off create request carries no featureValues at all");
  check(createOptions && !("model" in createOptions), "a fast-off create without a model omits the key for the daemon default");
  eq(result.agentId, "agent-off", "the fast-off create returns the run result");
  eq(result.workspaceId, "wks-off", "the run result carries the created workspace id");
  eq(result.created, true, "and marks that this launch created it");

  let missingFlag = null;
  try {
    await FAST_ENTRY.createFastAgent(
      { provider: "claude", model: "m", cwd: "C:\\caller", initialPrompt: "x" },
      { client: offClient, internals: { resolveExistingRunWorkspace: async () => null, buildWorkspaceSource: () => ({}) } },
    );
  } catch (caught) {
    missingFlag = caught;
  }
  eq(missingFlag && missingFlag.reason, "fast_payload_invalid", "a payload without a boolean fast flag is refused by name");

  let modelless = null;
  try {
    await FAST_ENTRY.createFastAgent(
      { fast: true, provider: "claude", cwd: "C:\\caller", initialPrompt: "x" },
      { client: offClient, internals: { resolveExistingRunWorkspace: async () => null, buildWorkspaceSource: () => ({}) } },
    );
  } catch (caught) {
    modelless = caught;
  }
  eq(modelless && modelless.reason, "fast_payload_invalid", "fast still requires an exact model in the payload");
}

section("bridge stdout keeps paseo run --json's object shape, plus the workspace identity");
{
  // The bridge result is the CLI's run --json object extended with workspaceId (and created) when
  // the launch resolved or created a workspace. That addition is deliberate: the CLI printed the
  // workspace id only in a textual preamble the bridge does not emit, and run-role's sidecar needs
  // the id. Nothing else may drift.
  const existing = T.parseJsonObject(fixture("run-success.txt"));
  const bridge = T.parseJsonObject(fixture("bridge-run-success.txt"));
  const bridgeBaseKeys = Object.keys(bridge || {}).filter((key) => key !== "workspaceId" && key !== "created").sort();
  eq(JSON.stringify(bridgeBaseKeys), JSON.stringify(Object.keys(existing || {}).sort()), "bridge and run fixtures share the run --json keys, workspace identity aside");
  check(!!(bridge && bridge.agentId && bridge.status && bridge.provider && bridge.cwd && typeof bridge.title === "string"), "bridge fixture parses as a complete run result");
}

section("createFastAgent — runner label arrays reach the daemon as the record it demands");
{
  // Found live: daemon.createAgent rejects an array with `"expected": "record"` at path ["labels"]
  // — a pretty-printed rejection whose first line is "[", which is the exact message the operator's
  // field report reduced to. The CLI turned repeated `--label k=v` flags into a record; the bridge
  // must do the same with the `k=v` arrays every runner passes.
  let createOptions = null;
  const client = {
    async createAgent(options) {
      createOptions = options;
      return { id: "agent-labeled", status: "running", provider: options.provider, cwd: options.cwd, title: "L" };
    },
    async close() {},
  };
  const result = await FAST_ENTRY.createFastAgent(
    {
      fast: false,
      provider: "claude",
      cwd: "C:\\caller",
      initialPrompt: "labelled launch",
      workspace: "wks-existing",
      labels: ["repo=Arbiter", "judgement=j003", "nonce=abc-123", "bare"],
      envForWorkspace: {},
    },
    {
      client,
      internals: {
        resolveExistingRunWorkspace: async (_client, id) => ({ id, cwd: "C:\\existing" }),
        buildWorkspaceSource: () => ({ kind: "directory", path: "C:\\caller" }),
      },
    },
  );
  eq(result.agentId, "agent-labeled", "the labelled create succeeds");
  check(
    !!createOptions && !Array.isArray(createOptions.labels) && typeof createOptions.labels === "object",
    "the create request carries labels as a record, never an array",
    JSON.stringify(createOptions && createOptions.labels),
  );
  eq(createOptions && createOptions.labels.repo, "Arbiter", "a k=v label becomes a record entry");
  eq(createOptions && createOptions.labels.nonce, "abc-123", "a value containing hyphens survives");
  eq(createOptions && createOptions.labels.bare, "", "a bare label becomes an empty-valued key");

  // A caller that already hands a record passes through untouched.
  createOptions = null;
  await FAST_ENTRY.createFastAgent(
    {
      fast: false,
      provider: "claude",
      cwd: "C:\\caller",
      initialPrompt: "record labels",
      workspace: "wks-existing",
      labels: { already: "record" },
      envForWorkspace: {},
    },
    {
      client,
      internals: {
        resolveExistingRunWorkspace: async (_client, id) => ({ id, cwd: "C:\\existing" }),
        buildWorkspaceSource: () => ({ kind: "directory", path: "C:\\caller" }),
      },
    },
  );
  eq(createOptions && createOptions.labels.already, "record", "record-shaped labels pass through unchanged");
}

section("createFastAgent ??creation carries fast and cleans a failed new workspace");
{
  let createOptions = null;
  let archived = null;
  let closed = false;
  const fakeClient = {
    async listProviderFeatures() {
      return { provider: "claude", features: [{ id: "fast_mode", type: "toggle", value: false }], error: null };
    },
    async createWorkspace() {
      return { workspace: { id: "wks-failed", workspaceDirectory: "C:\\failed" } };
    },
    async createAgent(options) {
      createOptions = options;
      throw new Error("creation refused");
    },
    async archiveWorkspace(id) {
      archived = id;
    },
    async close() {
      closed = true;
    },
  };
  let error = null;
  try {
    await withEnvironment({ PASEO_AGENT_ID: "agent-caller" }, () => FAST_ENTRY.createFastAgent(
      {
        fast: true,
        provider: "claude",
        model: "claude-opus-5",
        cwd: "C:\\caller",
        initialPrompt: "create this fast",
        newWorkspace: "worktree",
        worktreeSlug: "r003-t001",
        envForWorkspace: {},
      },
      {
        client: fakeClient,
        internals: {
          resolveExistingRunWorkspace: async () => ({ id: "unused", cwd: "C:\\unused" }),
          buildWorkspaceSource: () => ({ kind: "directory", path: "C:\\caller" }),
        },
      },
    ));
  } catch (caught) {
    error = caught;
  }
  eq(error && error.reason, "fast_creation_rejected", "a daemon create rejection has a named reason");
  eq(createOptions && createOptions.initialPrompt, "create this fast", "initial prompt is in the create request");
  eq(createOptions && createOptions.featureValues?.fast_mode, true, "fast mode is in the same create request");
  eq(createOptions && createOptions.callerAgentId, "agent-caller", "the worktree create request carries callerAgentId");
  eq(archived, "wks-failed", "a workspace created by a failed launch is archived");
  eq(closed, true, "the daemon connection closes after a failed launch");
}

section("winQuote");
{
  eq(T.winQuote("plain"), '"plain"', "wraps in quotes");
  eq(T.winQuote('has "quote"'), '"has \\"quote\\""', "escapes an embedded quote");
  eq(T.winQuote("ends\\"), '"ends\\\\"', "doubles a trailing backslash so it does not escape the closing quote");
}

section("isPathShellSafe");
{
  eq(T.isPathShellSafe("C:\\Users\\Lua\\ok"), true, "an ordinary path is safe");
  eq(T.isPathShellSafe("C:\\a\nb"), false, "a newline is not");
  eq(T.isPathShellSafe("C:\\%TEMP%\\x"), process.platform !== "win32", "a percent is unsafe on Windows only");
}

section("assertPromptSane");
{
  eq(T.assertPromptSane("write to /out.md from /brief.md", ["/out.md", "/brief.md"]).ok, true, "a complete prompt passes");
  eq(T.assertPromptSane("write somewhere", ["/out.md"]).reason, "prompt_missing_required_text", "a missing path is caught");
  eq(T.assertPromptSane("write to NaN", []).reason, "prompt_interpolation_broken", "a NaN interpolation is caught");
  eq(T.assertPromptSane("write to undefined", []).reason, "prompt_interpolation_broken", "an undefined interpolation is caught");
  eq(T.assertPromptSane("write to [object Object]", []).reason, "prompt_interpolation_broken", "a stringified object is caught");
}

section("parseDuration");
{
  eq(T.parseDuration("45m"), 45 * 60000, "minutes");
  eq(T.parseDuration("30s"), 30000, "seconds");
  eq(T.parseDuration("2h"), 2 * 3600000, "hours");
  eq(T.parseDuration("10"), 10 * 60000, "a bare number is minutes");
  eq(T.parseDuration("0"), 45 * 60000, "zero minutes falls back to the positive default");
  eq(T.parseDuration("0s"), 45 * 60000, "zero seconds falls back to the positive default");
  eq(T.parseDuration("-5m"), 45 * 60000, "negative durations fall back to the positive default");
  eq(T.parseDuration("nonsense"), 45 * 60000, "nonsense falls back to the default rather than NaN");
}

// ---------------------------------------------------------------- awaitCompletion permission state

section("awaitCompletion — permission becomes terminal after persistent wall-clock grace");
{
  const fake = makeFakePaseo();
  const dir = path.join(fake.dir, "await");
  mkdirSync(dir, { recursive: true });
  const marker = "<!-- await stub";
  try {
    await withEnvironment(
      {
        PASEO_CLI: fake.cli,
        FAKE_PASEO_MODE: "fast",
        FAKE_PASEO_STATE: path.join(dir, "blocked-state"),
        FAKE_PASEO_INSPECT_SEQUENCE: "permission,permission",
        FAKE_PASEO_COMPLETE_FILE: undefined,
      },
      async () => {
        const blockedStartedAt = Date.now();
        const blocked = await T.awaitCompletion({
          file: path.join(dir, "blocked.md"),
          stubMarker: marker,
          agentId: "fake-agent",
          deadlineMs: Date.now() + 8000,
          progressDir: dir,
          pollMs: 5,
          permissionGraceMs: 3000,
        });
        eq(blocked, "blocked_on_permission", "persistent permission reaches the terminal verdict");
        const blockedElapsedMs = Date.now() - blockedStartedAt;
        check(blockedElapsedMs >= 3000, "the permission verdict waits at least its wall-clock grace", `${blockedElapsedMs}ms`);

        const continuedFile = path.join(dir, "continued.md");
        process.env.FAKE_PASEO_STATE = path.join(dir, "continued-state");
        process.env.FAKE_PASEO_INSPECT_SEQUENCE = "permission,running";
        process.env.FAKE_PASEO_COMPLETE_FILE = continuedFile;
        const continued = await T.awaitCompletion({
          file: continuedFile,
          stubMarker: marker,
          agentId: "fake-agent",
          deadlineMs: Date.now() + 2000,
          progressDir: dir,
          pollMs: 5,
          permissionGraceMs: 1000,
        });
        eq(continued, "complete", "a permission sighting followed by running continues waiting");
        check(
          Number(readFileSync(path.join(dir, "continued-state.inspect-count"), "utf8")) >= 2,
          "the transient permission case reaches its following poll",
        );

        const settlingFile = path.join(dir, "settling.md");
        process.env.FAKE_PASEO_STATE = path.join(dir, "settling-state");
        process.env.FAKE_PASEO_INSPECT_SEQUENCE = "permission,permission";
        delete process.env.FAKE_PASEO_COMPLETE_FILE;
        const completionTimer = setTimeout(() => {
          writeFileSync(settlingFile, "# complete during settle\n");
          writeFileSync(`${settlingFile}.done`, "");
        }, 1000);
        try {
          const settled = await T.awaitCompletion({
            file: settlingFile,
            stubMarker: marker,
            agentId: "fake-agent",
            deadlineMs: Date.now() + 2000,
            progressDir: dir,
            pollMs: 5,
            permissionGraceMs: 100,
          });
          eq(settled, "complete", "a worker finishing during permission settle is reported complete");
        } finally {
          clearTimeout(completionTimer);
        }
      },
    );
  } finally {
    rmSync(fake.dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- label recovery

section("findAgentByLabels — recovery never guesses among label matches");
{
  const fake = makeFakePaseo();
  const argsFile = path.join(fake.dir, "ls-args.json");
  const labels = ["run=run-001", "task=t002"];
  try {
    await withEnvironment(
      {
        PASEO_CLI: fake.cli,
        FAKE_PASEO_MODE: "fast",
        FAKE_PASEO_ARGS_FILE: argsFile,
        FAKE_PASEO_LS_FILE: path.join(FIX, "ls-empty.json"),
      },
      async () => {
        const missingLabels = await T.findAgentByLabels(undefined);
        eq(missingLabels.status, "error", "missing labels are an explicit error");
        eq(missingLabels.reason, "no_labels", "missing labels name no_labels");
        const emptyLabels = await T.findAgentByLabels([]);
        eq(emptyLabels.status, "error", "empty labels are an explicit error");
        eq(emptyLabels.reason, "no_labels", "empty labels name no_labels");

        const none = await T.findAgentByLabels(labels);
        eq(none.status, "none", "zero label matches are explicit");
        eq(none.agent, null, "zero matches do not produce an agent");

        process.env.FAKE_PASEO_LS_FILE = path.join(FIX, "ls-one.json");
        const one = await T.findAgentByLabels(labels);
        eq(one.status, "found", "one label match is returned");
        eq(one.agent.id, "6a0a317e-fa37-40a4-a58d-7c3bd7562f61", "the unique matching agent is preserved");

        process.env.FAKE_PASEO_LS_FILE = path.join(FIX, "ls-two.json");
        const many = await T.findAgentByLabels(labels);
        eq(many.status, "ambiguous", "multiple label matches are explicit");
        eq(many.agent, null, "ambiguous matches do not produce an agent");
        eq(many.agents.length, 2, "all ambiguous candidates remain available to the caller");

        const args = JSON.parse(readFileSync(argsFile, "utf8"));
        check(args.includes("-g"), "label recovery asks for the global agent listing");
        eq(args.filter((arg) => arg === "--label").length, labels.length, "every label is passed as a filter");
        check(labels.every((label) => args.includes(label)), "the label filters are passed together as an AND set");

        const timedOut = await T.findAgentByLabels(labels, {
          run: async () => ({ code: null, out: "", err: "", timedOut: true, reason: "launch_timeout" }),
        });
        eq(timedOut.status, "error", "a timed-out label listing is an explicit error");
        eq(timedOut.reason, "launch_timeout", "a timed-out label listing preserves launch_timeout");
        eq(timedOut.timedOut, true, "a timed-out label listing preserves its timeout marker");
      },
    );
  } finally {
    rmSync(fake.dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- completion

section("outputState — completion is a file, never a report");
{
  const tmp = path.join(os.tmpdir(), "transport-test");
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  const f = path.join(tmp, "out.md");
  const STUB = "<!-- stub";

  eq(T.outputState(f, STUB), "missing", "no file is missing");
  writeFileSync(f, "   \n");
  eq(T.outputState(f, STUB), "missing", "a whitespace-only file is missing, not complete");
  writeFileSync(f, "<!-- stub: replace -->");
  eq(T.outputState(f, STUB), "stub", "the stub marker is not evidence");
  writeFileSync(f, "# Real content\n");
  eq(T.outputState(f, STUB), "stub", "real content without its sentinel is still not finished");
  writeFileSync(`${f}.done`, "");
  eq(T.outputState(f, STUB), "complete", "content plus sentinel is complete");
  writeFileSync(f, "<!-- stub: replace -->");
  eq(T.outputState(f, STUB), "stub", "a sentinel cannot rescue a file that is still the stub");
  rmSync(tmp, { recursive: true, force: true });
}

// ---------------------------------------------------------------- progress

section("makeProgressWatcher — idle is not finished, so progress is measured on disk");
{
  const dir = path.join(os.tmpdir(), "progress-test");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(path.join(dir, "round-1", "c1"), { recursive: true });
  const w = T.makeProgressWatcher(dir);

  const first = w.sinceChange();
  check(first < 1000, "a fresh watcher reports a recent change", `${first}ms`);

  // A file appearing anywhere under the directory, at any depth, is progress. This is the whole
  // point: an arbiter waiting on a background committee round is idle while its members write.
  writeFileSync(path.join(dir, "round-1", "c1", "evidence1-c1.md"), "work");
  eq(w.sinceChange() < 1000, true, "a file written in a nested directory resets the clock");

  const before = w.sinceChange();
  await new Promise((r) => setTimeout(r, 120));
  const after = w.sinceChange();
  check(after > before, "with nothing written, the elapsed time grows", `${before}ms → ${after}ms`);

  check(T.IDLE_GRACE_MS >= 5 * 60 * 1000, "the grace window is generous enough for a background round", `${T.IDLE_GRACE_MS}ms`);
  check(T.PERMISSION_GRACE_MS >= 15 * 1000, "the permission grace default is at least fifteen seconds", `${T.PERMISSION_GRACE_MS}ms`);
  eq(T.newestMtimeUnder(path.join(dir, "does-not-exist")), 0, "a missing directory is zero, not a throw");
  rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- report

console.log(
  `\n${failures === 0 ? `all ${checks} transport checks passed` : `${failures} of ${checks} check(s) failed`}`,
);
// ---------------------------------------------------------------- provider families

section("provider families — an extends provider is the same provider");
{
  const providers = { "codex-sub": { extends: "codex" }, "claude-next": { extends: "claude" }, loop: { extends: "loop" }, a: { extends: "b" }, b: { extends: "a" } };
  eq(T.providerFamily("codex-sub", { providers }), "codex", "codex-sub is the codex family");
  eq(T.providerFamily("codex", { providers }), "codex", "a built-in provider is its own family");
  eq(T.providerFamily("copilot", { providers }), "copilot", "an id with no entry is its own family");
  eq(T.providerFamily("loop", { providers }), "loop", "a self-referencing entry terminates");
  eq(T.providerFamily("a", { providers }), "a", "a cycle terminates at the first repeat");
  check(T.sameProviderFamily("codex-sub", "codex", { providers }), "codex-sub and codex are the same provider for independence rules");
  check(!T.sameProviderFamily("codex-sub", "claude-next", { providers }), "codex-sub and claude-next are different");
  check(!T.sameProviderFamily("", "", { providers }), "two empty ids are not a match");
  eq(T.providerFamily("codex-sub", { providers: {} }), "codex-sub", "without config an id stands alone");
  check(typeof T.readPaseoProviders("D:\nowhere") === "object", "a missing config reads as no providers, never a throw");
}

console.log(
  "\nFixtures were captured with: paseo run --json / paseo inspect <id> --json /" +
    " paseo ls --json. Recapture them if the CLI output changes.",
);
process.exit(failures === 0 ? 0 : 1);
