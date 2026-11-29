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
// The ledger is append-only, so its tests append too.
import { appendFileSync } from "node:fs";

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
  {
    // Paseo 0.13+ answers Codex with a speed select instead of a fast_mode toggle.
    const speed = {
      provider: "codex",
      features: [
        {
          type: "select",
          id: "service_tier",
          label: "Speed",
          value: "default",
          options: [
            { id: "default", label: "Normal", isDefault: true },
            { id: "fast", label: "Fast" },
          ],
        },
        { type: "toggle", id: "plan_mode", label: "Plan", value: false },
      ],
      error: null,
    };
    const decision = FAST_ENTRY.decideFastCapability(speed, "codex", "gpt-6.2-sol");
    eq(decision.status, "supported", "a Codex speed select with a Fast choice is supported");
    eq(
      JSON.stringify(FAST_ENTRY.fastFeatureValues(decision)),
      JSON.stringify({ service_tier: "fast" }),
      "  and Fast is requested as service_tier=fast",
    );
    const normalOnly = {
      ...speed,
      features: [{ ...speed.features[0], options: [speed.features[0].options[0]] }],
    };
    eq(
      FAST_ENTRY.decideFastCapability(normalOnly, "codex", "gpt-6.2-sol").reason,
      "fast_mode_unsupported",
      "a Codex speed select without a Fast choice is refused",
    );
    eq(
      JSON.stringify(FAST_ENTRY.fastFeatureValues(FAST_ENTRY.decideFastCapability(supported, "claude", "claude-opus-5"))),
      JSON.stringify({ fast_mode: true }),
      "  and Claude still requests fast_mode=true",
    );
  }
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
    eq(runtime.daemonTarget, path.join(layout.asar, "node_modules", "@getpaseo", "cli", "dist", "utils", "daemon-target.js"), "runtime pins the 0.9.1 CLI target selector");

    const missingPieces = [
      ["cli", layout.cli, "paseo_cli_missing"],
      ["exe", layout.exe, "paseo_runtime_executable_missing"],
      ["runner", layout.runner, "paseo_runtime_runner_missing"],
      ["asar", layout.asar, "paseo_runtime_cli_root_missing"],
    ];
    for (const [label, , reason] of missingPieces) {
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

section("0.9.1 bridge supplies the CLI-selected daemon target");
{
  const selections = [];
  const connections = [];
  let closes = 0;
  const internals = {
    selectDaemonTarget(options, env) {
      selections.push({ options, home: env.PASEO_HOME });
      return options.host ? { kind: "endpoint", host: options.host } : { kind: "instance", home: env.PASEO_HOME };
    },
    async connectToDaemon(options) {
      connections.push(options);
      return {
        async createAgent(request) {
          return { id: "agent-target", status: "running", provider: request.provider, cwd: request.cwd, title: "Target" };
        },
        async close() { closes++; },
      };
    },
    async resolveExistingRunWorkspace(_client, id) { return { id, cwd: "C:\\workspace" }; },
    buildWorkspaceSource() { throw new Error("existing workspace should not be rebuilt"); },
  };
  const payload = { fast: false, provider: "claude", cwd: "C:\\workspace", workspace: "wks-1", initialPrompt: "probe target" };
  await withEnvironment({ PASEO_HOME: "C:\\isolated-paseo-091", PASEO_HOST: undefined }, async () => {
    await FAST_ENTRY.createFastAgent(payload, { internals });
    await FAST_ENTRY.createFastAgent({ ...payload, host: "127.0.0.1:6768" }, { internals });
  });
  eq(JSON.stringify(selections[0]?.options), "{}", "local launch asks the CLI selector for its default target");
  eq(selections[0]?.home, "C:\\isolated-paseo-091", "target selection sees the caller's isolated PASEO_HOME");
  eq(connections[0]?.target?.kind, "instance", "local launch connects to the selected instance");
  eq(selections[1]?.options?.host, "127.0.0.1:6768", "explicit host reaches the CLI selector");
  eq(connections[1]?.target?.host, "127.0.0.1:6768", "explicit host reaches connectToDaemon as an endpoint target");
  eq(closes, 2, "both 0.9.1 daemon connections close after launch");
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
  eq(
    T.readAgentState('{"Status":"running","PendingPermissions":[{"id":"p1","tool":"Bash"}]}').status,
    "permission",
    "a running agent with a waiting request reports permission",
  );
  eq(T.readAgentState('{"Status":"running","PendingPermissions":[]}').status, "running", "  and an empty list changes nothing");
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
  // resources/bin/paseo.cmd and ~/.local/bin/paseo.cmd. The sanitized three-character username
  // preserves the measured command length. Spelled out so the expansion is read, not described.
  const MEASURED_CLI = String.raw`C:\Users\Ada\AppData\Local\Programs\Paseo\resources\bin\paseo.cmd`;
  const MEASURED_FALLBACK = String.raw`C:\Users\Ada\.local\bin\paseo.cmd`;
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

section("bridge self-check — loads the pinned internals and creates nothing");
{
  const fakeChild = (code, out, err) => () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    queueMicrotask(() => {
      if (out) child.stdout.emit("data", out);
      if (err) child.stderr.emit("data", err);
      child.emit("close", code);
    });
    return child;
  };
  let argv = null;
  const runtime = () => ({ exe: "C:\\Paseo\\Paseo.exe", runner: "C:\\Paseo\\runner.js", asar: "C:\\Paseo\\app.asar" });
  const ok = await FAST_LAUNCH.checkFastBridge({
    resolveRuntime: runtime,
    entryPath: "C:\\committee\\fast-launch-entry.mjs",
    spawn: (_exe, args) => { argv = args; return fakeChild(0, '{"ok":true}\n')(); },
  });
  eq(ok.ok, true, "a bridge that loads its internals checks ok");
  eq(argv && argv.slice(3).join(" "), "--check-internals C:\\Paseo\\app.asar", "the check passes only the asar, no payload");
  const moved = await FAST_LAUNCH.checkFastBridge({
    resolveRuntime: runtime,
    entryPath: "C:\\committee\\fast-launch-entry.mjs",
    spawn: fakeChild(1, "", `${FAST_LAUNCH.FAST_LAUNCH_ERROR}\tfast_bridge_client_missing\t"gone"\n`),
  });
  eq(moved.reason, "fast_bridge_client_missing", "a moved internal is named by its reason");
  const absent = await FAST_LAUNCH.checkFastBridge({ resolveRuntime: () => { throw new Error("no Paseo"); } });
  eq(absent.ok, false, "a missing Paseo reports instead of throwing");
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
  eq(T.isPathShellSafe("C:\\Users\\Ada\\ok"), true, "an ordinary path is safe");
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

  // A worker's worktree counts too, except the folders that change on their own.
  const worktree = path.join(dir, "worktree");
  mkdirSync(path.join(worktree, "node_modules", "pkg"), { recursive: true });
  mkdirSync(path.join(worktree, "src"), { recursive: true });
  const both = T.makeProgressWatcher(path.join(dir, "round-1"), [worktree]);
  await new Promise((r) => setTimeout(r, 120));
  const quiet = both.sinceChange();
  writeFileSync(path.join(worktree, "node_modules", "pkg", "cache.json"), "{}");
  check(both.sinceChange() >= quiet, "a write under node_modules is not the worker's progress");
  writeFileSync(path.join(worktree, "src", "fix.ts"), "fixed");
  check(both.sinceChange() < 100, "a write in the worktree resets the clock");
  rmSync(dir, { recursive: true, force: true });
}

section("awaitCompletion — a quiet idle agent is asked once before it is given up on");
{
  const dir = path.join(os.tmpdir(), "nudge-test");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "out.md");
  const inspectAs = (statuses) => {
    let i = 0;
    return async () => JSON.stringify({ Status: statuses[Math.min(i++, statuses.length - 1)] });
  };
  const opts = () => ({ file, stubMarker: "<!-- stub", agentId: "a", deadlineMs: Date.now() + 5000, progressDir: dir, pollMs: 5, graceMs: 100 });

  // Asked, and still nothing: given up after a second grace window, with exactly one question.
  let asked = 0;
  const silent = await T.awaitCompletion({ ...opts(), inspect: inspectAs(["idle"]), nudge: async () => { asked++; } });
  eq(silent, "no_output", "an agent that never answers is given up on");
  eq(asked, 1, "after exactly one question");

  // Each question gets a short answering turn, then the agent waits again; after the second
  // answer it finishes. It is never given up on.
  asked = 0;
  let answerPolls = 0;
  const answering = await T.awaitCompletion({
    ...opts(),
    inspect: async () => {
      if (answerPolls > 0) {
        answerPolls--;
        if (answerPolls === 0 && asked >= 2) {
          writeFileSync(file, "# done\n");
          writeFileSync(`${file}.done`, "");
        }
        return JSON.stringify({ Status: "running" });
      }
      return JSON.stringify({ Status: "idle" });
    },
    nudge: async () => { asked++; answerPolls = 3; },
  });
  eq(answering, "complete", "an agent that answers each question keeps being waited on");
  eq(asked, 2, "and is asked again only after a new quiet window");

  // Without a nudge function, idle and quiet settles as before.
  eq(await T.awaitCompletion({ ...opts(), file: path.join(dir, "other.md"), inspect: inspectAs(["idle"]) }), "no_output", "no nudge keeps the old behavior");
  rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- memory brake

// Every reading is injected. The night this guard was written for is reproduced here as two
// numbers — 0.8 GB free of 15.92 — rather than as pressure, so the check that matters runs on any
// machine, at any memory level, in microseconds.
section("assertMemoryHeadroom — the freeze reproduced as numbers");
{
  const GB = 1024 * 1024 * 1024;
  const providers = { "codex-sub": { extends: "codex" } };
  const limits = T.readMemoryLimits({ env: {}, file: path.join(os.tmpdir(), "no-such-limits.json") });
  const gate = (provider, freeGb, totalGb = 15.92, extra = {}) =>
    T.assertMemoryHeadroom({ provider, freeBytes: freeGb * GB, totalBytes: totalGb * GB, limits, providers, ...extra });

  eq(T.DEFAULT_MIN_FREE_MB, 3072, "the floor is 3 GB, above the ~2 GB where the machine was still healthy");
  eq(T.DEFAULT_MIN_FREE_PCT, 15, "and a fraction for a machine these numbers were not measured on");
  eq(limits.state, "on", "absent configuration reads as the brake being on");
  eq(limits.source, "default", "  from the defaults, with no file and no environment");

  const healthy = gate("claude", 7);
  check(healthy.ok === true, "7 GB free on a 16 GB machine launches a claude role", JSON.stringify(healthy));
  eq(healthy.floorMb, 3072, "  the absolute floor binds on this machine, not the 15%");
  eq(healthy.requiredMb, 3840, "  3072 floor plus a 768 claude reserve");

  // The measurement the whole guard exists for.
  const freeze = gate("claude", 0.8);
  eq(freeze.ok, false, "0.8 GB free — the freeze — refuses a claude launch");
  eq(freeze.reason, "memory_low", "  by name");
  eq(freeze.waitable, true, "  and says waiting could change the answer");
  check(/819 MB usable/.test(freeze.detail) && /3840 MB/.test(freeze.detail), "  carrying the arithmetic", freeze.detail);

  // The death spiral, at the exact moment it used to start: an agent has just died of OOM and
  // freed its 263 MB, and the machinery wants to launch its replacement.
  eq(gate("claude", 1.06).ok, false, "an agent dying of OOM does not free enough to launch its replacement");

  // The asymmetry the census demands: the reviewer role spawns two agents per review and the
  // claude half is the one that died first, 19 of 19 errored agents.
  const tight = 3.7;
  eq(gate("codex-sub", tight).reserveMb, 512, "codex-sub is priced as codex, by family");
  eq(gate("claude", tight).reserveMb, 768, "claude is priced as claude");
  eq(gate("copilot", tight).reserveMb, 768, "an unknown provider is priced as the fattest known one, never cheaper");
  eq(gate("codex-sub", tight).ok, true, "at 3.7 GB free the codex seat launches");
  eq(gate("claude", tight).ok, false, "  and the claude one does not");

  const big = T.assertMemoryHeadroom({ provider: "claude", freeBytes: 8 * GB, totalBytes: 64 * GB, limits, providers });
  eq(big.floorMb, 9831, "on a 64 GB machine the percentage binds instead of the constant");
  eq(big.requiredMb, 10599, "  so a launch needs 10599 MB there, where 3840 would do on 16 GB");
  eq(big.ok, false, "  and 8 GB free — plenty on this machine — is not enough on that one");

  const debtFree = gate("claude", 4.2);
  eq(debtFree.ok, true, "4.2 GB free grants with no debt");
  const inDebt = gate("claude", 4.2, 15.92, { inFlightMb: 768 });
  eq(inDebt.ok, false, "  and refuses once a launch granted seconds ago is counted against it");
  eq(inDebt.inFlightMb, 768, "  with the debt reported");

  const unreachable = T.assertMemoryHeadroom({ provider: "claude", freeBytes: 1 * GB, totalBytes: 4 * GB, limits, providers });
  eq(unreachable.reason, "memory_floor_unreachable", "a floor this machine can never reach is a misconfiguration");
  eq(unreachable.waitable, false, "  and nobody is told to wait for memory that does not exist");
}

section("readMemoryLimits — the file is the live knob, and a bad value never disables the brake");
{
  const GB = 1024 * 1024 * 1024;
  const none = path.join(os.tmpdir(), "no-such-limits.json");
  const file = path.join(os.tmpdir(), "committee-test-limits.json");
  rmSync(file, { force: true });

  const bad = T.readMemoryLimits({ env: { COMMITTEE_MIN_FREE_MB: "lots" }, file: none });
  eq(bad.error && bad.error.reason, "memory_limit_invalid", "a non-numeric environment limit is refused by name");
  const refusedByBadLimit = T.assertMemoryHeadroom({ freeBytes: 9 * GB, totalBytes: 16 * GB, limits: bad });
  eq(refusedByBadLimit.ok, false, "  and that limits object refuses a launch on a machine with 9 GB free");
  eq(refusedByBadLimit.waitable, false, "  because a bad limit is a statement, not pressure");

  eq(
    T.readMemoryLimits({ env: { COMMITTEE_MIN_FREE_PCT: "95" }, file: none }).error.reason,
    "memory_limit_out_of_range",
    "a percentage above the allowed range is refused by its own reason",
  );
  eq(
    T.readMemoryLimits({ env: { COMMITTEE_MEMORY_BRAKE: "maybe" }, file: none }).error.reason,
    "memory_limit_invalid",
    "an unrecognised brake state is refused rather than read as truthy",
  );

  eq(T.readMemoryLimits({ env: { COMMITTEE_MEMORY_BRAKE: "off" }, file: none }).state, "off", "off is off");
  eq(T.readMemoryLimits({ env: { COMMITTEE_MEMORY_BRAKE: "refuse" }, file: none }).state, "refuse", "refuse is the operator's hold");
  const off = T.assertMemoryHeadroom({
    provider: "claude",
    freeBytes: 1024 * 1024,
    totalBytes: 16 * GB,
    limits: T.readMemoryLimits({ env: { COMMITTEE_MEMORY_BRAKE: "off" }, file: none }),
  });
  check(off.ok === true && off.skipped === true, "a brake turned off grants at 1 MB free and says it skipped", JSON.stringify(off));
  const held = T.assertMemoryHeadroom({
    provider: "claude",
    freeBytes: 12 * GB,
    totalBytes: 16 * GB,
    limits: T.readMemoryLimits({ env: { COMMITTEE_MEMORY_BRAKE: "refuse" }, file: none }),
  });
  eq(held.reason, "memory_brake_held", "a held brake refuses at 12 GB free");
  eq(held.waitable, false, "  and waiting cannot lift an operator's hold");

  // limits.json is the surface that takes effect on a running machine: a runner is a grandchild of
  // the Paseo daemon and inherits the environment the daemon was started with, and the machinery
  // may not restart the daemon.
  writeFileSync(file, JSON.stringify({ memory: { minFreeMb: 1024, reserveMb: { claude: 256 } } }));
  const fromFile = T.readMemoryLimits({ env: {}, file });
  eq(fromFile.minFreeMb, 1024, "limits.json lowers the floor");
  eq(fromFile.reserveMb.claude, 256, "  and the per-family reserve");
  eq(fromFile.reserveMb.codex, 512, "  leaving the families it did not name at their defaults");
  eq(fromFile.source, "limits", "  and says where it came from");
  eq(T.readMemoryLimits({ env: { COMMITTEE_MIN_FREE_MB: "2048" }, file }).minFreeMb, 2048, "the environment wins over the file");

  writeFileSync(file, JSON.stringify({ memory: { minFreeMb: "3072" } }));
  eq(T.readMemoryLimits({ env: {}, file }).error.reason, "memory_limit_invalid", 'a quoted "3072" in the file is refused, not coerced');

  writeFileSync(file, "{ not json");
  const unreadable = T.readMemoryLimits({ env: {}, file });
  eq(unreadable.minFreeMb, 3072, "an unparsable optional file leaves the defaults standing");
  eq(unreadable.error, null, "  and is a warning rather than a refusal — the defaults ARE the guard");
  check(/limits_unreadable/.test(unreadable.warning || ""), "  with the warning named", unreadable.warning);
  rmSync(file, { force: true });
}

section("awaitMemoryHeadroom — a bounded wait that runs the reaper between tries");
{
  const GB = 1024 * 1024 * 1024;
  const limits = T.readMemoryLimits({ env: {}, file: path.join(os.tmpdir(), "no-such-limits.json") });
  const noSleep = async () => {};

  // Blocked twice; the reaper frees room before the third read. This is the deadlock guard: memory
  // is freed by an agent finishing or by a runner deleting an idle one, and during the wait this
  // process is the only thing awake to do the second.
  let reaps = 0;
  let reading = 1 * GB;
  const freed = await T.awaitMemoryHeadroom({
    provider: "claude",
    limits,
    attempts: 3,
    pollMs: 1000,
    read: () => ({ freeBytes: reading, totalBytes: 16 * GB }),
    inFlight: () => 0,
    grant: () => 1,
    sleepFn: noSleep,
    providers: {},
    onBlocked: async () => {
      reaps += 1;
      if (reaps === 2) reading = 9 * GB;
    },
  });
  eq(freed.ok, true, "room that appears while waiting is taken");
  eq(freed.attempts, 3, "  on the third try");
  eq(reaps, 2, "  and the reaper ran between every blocked pair");

  let starvedReaps = 0;
  const starved = await T.awaitMemoryHeadroom({
    provider: "claude",
    limits,
    attempts: 3,
    pollMs: 1000,
    read: () => ({ freeBytes: 1 * GB, totalBytes: 16 * GB }),
    inFlight: () => 0,
    grant: () => 1,
    sleepFn: noSleep,
    providers: {},
    onBlocked: async () => { starvedReaps += 1; },
  });
  eq(starved.reason, "memory_low", "a machine that frees nothing fails by name rather than hanging");
  eq(starved.attempts, 3, "  after its bounded number of tries");
  eq(starvedReaps, 2, "  having run the reaper on every blocked check but the last");
  eq(starved.waitedMs, 2000, "  and reports how long it waited");

  let heldReaps = 0;
  const held = await T.awaitMemoryHeadroom({
    provider: "claude",
    limits: T.readMemoryLimits({ env: { COMMITTEE_MEMORY_BRAKE: "refuse" }, file: path.join(os.tmpdir(), "none.json") }),
    attempts: 3,
    pollMs: 1000,
    read: () => ({ freeBytes: 12 * GB, totalBytes: 16 * GB }),
    inFlight: () => 0,
    grant: () => 1,
    sleepFn: async () => { throw new Error("a non-waitable refusal must not sleep"); },
    providers: {},
    onBlocked: async () => { heldReaps += 1; },
  });
  eq(held.reason, "memory_brake_held", "a refusal waiting cannot fix returns at once");
  eq(held.attempts, 1, "  on the first try");
  eq(heldReaps, 0, "  without reaping anything");

  // A grant charges the ledger exactly what it was judged against, so the next runner sees the
  // launch before freemem does.
  let charged = null;
  const granted = await T.awaitMemoryHeadroom({
    provider: "codex-sub",
    limits,
    attempts: 1,
    read: () => ({ freeBytes: 9 * GB, totalBytes: 16 * GB }),
    inFlight: () => 0,
    grant: (mb) => { charged = mb; return 1; },
    sleepFn: noSleep,
    providers: { "codex-sub": { extends: "codex" } },
  });
  eq(granted.ok, true, "a codex-sub launch is granted with 9 GB free");
  eq(charged, 512, "  and charges the ledger the codex reserve it was judged against");
}

section("the in-flight ledger — what freemem cannot see yet");
{
  const marks = path.join(TEST_ROOTS.committeeHome, "spawn-marks");
  const file = path.join(marks, "memory-grants.json");
  rmSync(file, { force: true });

  eq(T.readInFlightMb({ file }), 0, "a missing ledger is no debt, never a throw");
  const now = Date.now();
  T.noteLaunchGranted(768, { file, now });
  T.noteLaunchGranted(512, { file, now });
  eq(T.readInFlightMb({ file, now }), 1280, "two fresh grants are both counted");
  eq(T.readInFlightMb({ file, now: now + 90000 }), 0, "and both have been paid off ninety seconds later");
  writeFileSync(file, "{ half-writ");
  eq(T.readInFlightMb({ file }), 0, "a half-written ledger reads as no debt — the floor still stands");
  rmSync(file, { force: true });
}

// ---------------------------------------------------------------- runtime reclamation

section("deleteAgent — the only operation that frees a runtime, and its two traps");
section("archiveAgent — a finished role leaves the active list, best effort");
{
  const id = "04b20d64-1111-2222-3333-444455556666";
  let vector = null;
  const archived = await T.archiveAgent(id, {
    run: async (args) => { vector = args; return { code: 0, out: JSON.stringify({ agentId: id, status: "archived", archivedAt: "2026-11-29T00:00:00.000Z" }), err: "" }; },
  });
  eq(archived.status, "archived", "an archive the CLI confirms is archived");
  eq(JSON.stringify(vector), JSON.stringify(["archive", id, "--force", "--json"]), "  forced, because a role seals its output before its last turn ends");
  for (const err of [
    JSON.stringify({ error: { code: "AGENT_ALREADY_ARCHIVED", message: "Agent 04b20d6 is already archived" } }),
    JSON.stringify({ error: { code: "AGENT_NOT_FOUND", message: "Agent not found: 04b20d64" } }),
  ]) {
    eq((await T.archiveAgent(id, { run: async () => ({ code: 1, out: "", err }) })).status, "already", "an agent already archived or gone counts as done");
  }
  eq((await T.archiveAgent(id, { run: async () => ({ code: 1, out: "", err: "daemon unreachable" }) })).status, "error", "any other failure is named");
  let calls = 0;
  eq((await T.archiveAgent("--all", { run: async () => { calls += 1; return {}; } })).reason, "not_an_agent_id", "a flag never reaches the CLI as an id");
  eq(calls, 0, "  and spends no CLI call");
}

{
  const ok = { code: 0, out: JSON.stringify({ deletedCount: 1, agentIds: ["04b20d64-1111-2222-3333-444455556666"] }), err: "" };
  let vector = null;
  const deleted = await T.deleteAgent("04b20d64-1111-2222-3333-444455556666", {
    run: async (args) => { vector = args; return ok; },
  });
  eq(deleted.status, "deleted", "a delete that reports one agent deleted is a delete");
  eq(JSON.stringify(vector), JSON.stringify(["delete", "04b20d64-1111-2222-3333-444455556666", "--json"]), "the vector is exactly the id and --json");
  check(!vector.includes("--all") && !vector.includes("--cwd"), "  never --all, never --cwd");

  // `paseo delete` takes --all and --cwd, which delete every agent on the machine or in a
  // directory, and commander would read an id of "--all" as that option — exiting 0 with a large
  // deletedCount and nothing looking unusual anywhere downstream.
  let cliCalls = 0;
  const counting = async () => { cliCalls += 1; return ok; };
  for (const hostile of ["--all", "--cwd", "-f", " --all", "", null]) {
    const refused = await T.deleteAgent(hostile, { run: counting });
    eq(refused.reason, "not_an_agent_id", `an id of ${JSON.stringify(hostile)} never reaches the CLI`);
  }
  eq(cliCalls, 0, "  and none of them spent a CLI call");
  eq((await T.deleteAgent("abc", { run: counting })).reason, "not_an_agent_id", "a truncated id is refused: delete resolves a PREFIX, and a prefix can resolve to the wrong agent");
  eq(cliCalls, 0, "  also without reaching the CLI");

  // EXIT 0 IS NOT PROOF. A per-agent failure inside `paseo delete` is swallowed into a stderr
  // warning and the command still exits 0 with deletedCount 0.
  const silent = await T.deleteAgent("04b20d64-1111-2222-3333-444455556666", {
    run: async () => ({ code: 0, out: JSON.stringify({ deletedCount: 0, agentIds: [] }), err: "Warning: Failed to delete agent 04b20d6: busy" }),
  });
  eq(silent.status, "error", "exit 0 with deletedCount 0 is not a delete");
  eq(silent.reason, "delete_reported_none", "  and says so by name rather than reporting freed memory that is still held");

  for (const err of [
    JSON.stringify({ error: { code: "AGENT_NOT_FOUND", message: "No agent found matching: 04b20d64" } }),
    JSON.stringify({ error: { code: "DELETE_AGENT_FAILED", message: "Failed to delete agent(s): Agent not found: 04b20d64" } }),
  ]) {
    const gone = await T.deleteAgent("04b20d64-1111-2222-3333-444455556666", { run: async () => ({ code: 1, out: "", err }) });
    eq(gone.status, "gone", "an agent that is already gone is success, not failure — a reaper must be idempotent");
  }

  const mismatch = await T.deleteAgent("04b20d64-1111-2222-3333-444455556666", {
    run: async () => ({ code: 0, out: JSON.stringify({ deletedCount: 1, agentIds: ["someone-else-entirely"] }), err: "" }),
  });
  eq(mismatch.reason, "delete_target_mismatch", "a delete that names a different agent is a fact to stop on");

  const timedOut = await T.deleteAgent("04b20d64-1111-2222-3333-444455556666", {
    run: async () => ({ code: null, out: "", err: "", timedOut: true, reason: "launch_timeout" }),
  });
  eq(timedOut.reason, "launch_timeout", "a timed-out delete is an unknown outcome, never an assumed one");
  eq(
    (await T.deleteAgent("04b20d64-1111-2222-3333-444455556666", { run: async () => ({ code: 0, out: "not json", err: "" }) })).reason,
    "delete_unparsable",
    "and unparsable output is reported rather than read as success",
  );
}

section("exportAgentTranscript — the transcript is written before the hard delete, or not at all");
{
  const dir = path.join(os.tmpdir(), "committee-test-transcripts");
  rmSync(dir, { recursive: true, force: true });
  const file = path.join(dir, "R1-C1.txt");
  const id = "04b20d64-1111-2222-3333-444455556666";

  let vector = null;
  const exported = await T.exportAgentTranscript(id, file, {
    run: async (args) => { vector = args; return { code: 0, out: "member said things\n", err: "" }; },
  });
  eq(exported.status, "exported", "a timeline is written to the file it was asked for");
  eq(readFileSync(file, "utf8"), "member said things\n", "  verbatim");
  eq(JSON.stringify(vector), JSON.stringify(["logs", id]), "the vector is the id alone");
  check(!vector.includes("--json"), "  leaves logs in its plain transcript format");
  check(!vector.includes("-f") && !vector.includes("--follow"), "  and never --follow, which streams until interrupted");

  const tailed = await T.exportAgentTranscript(id, file, {
    tail: 40,
    run: async (args) => { vector = args; return { code: 0, out: "tail\n", err: "" }; },
  });
  eq(tailed.status, "exported", "an explicit tail is honoured");
  eq(JSON.stringify(vector), JSON.stringify(["logs", id, "--tail", "40"]), "  as the CLI's own option");

  eq(
    (await T.exportAgentTranscript(id, file, { run: async () => ({ code: 0, out: "   \n", err: "" }) })).status,
    "empty",
    "an empty timeline is not a failure and writes nothing",
  );
  eq(
    (await T.exportAgentTranscript(id, file, { run: async () => ({ code: 1, out: "", err: "Error: No agent found matching: 04b20d64" }) })).status,
    "gone",
    "an agent already deleted has no transcript to lose",
  );
  eq(
    (await T.exportAgentTranscript(id, file, { run: async () => ({ code: 1, out: "", err: "daemon is down" }) })).reason,
    "logs_failed",
    "any other failure is named",
  );
  eq((await T.exportAgentTranscript("--all", file, { run: async () => ({ code: 0, out: "x", err: "" }) })).reason, "not_an_agent_id", "the id guard covers the logs vector too");
  eq((await T.exportAgentTranscript(id, "", { run: async () => ({ code: 0, out: "x", err: "" }) })).reason, "bad_transcript_path", "and a caller must name a file");

  const big = await T.exportAgentTranscript(id, file, {
    maxBytes: 32,
    run: async () => ({ code: 0, out: "x".repeat(200) + "END", err: "" }),
  });
  eq(big.status, "exported", "an oversized transcript still lands");
  check(/truncated to the last 32/.test(readFileSync(file, "utf8")), "  truncated, and saying so");
  check(/END/.test(readFileSync(file, "utf8")), "  keeping the tail, which is what a person opens it to see");
  rmSync(dir, { recursive: true, force: true });
}

section("reapAgent — the order is the invariant");
{
  const dir = path.join(os.tmpdir(), "committee-test-reap");
  rmSync(dir, { recursive: true, force: true });
  const id = "04b20d64-1111-2222-3333-444455556666";
  const sequence = [];
  const outcome = await T.reapAgent(id, {
    transcriptFile: path.join(dir, "R1-C1.txt"),
    run: async (args) => {
      sequence.push(args[0]);
      if (args[0] === "logs") return { code: 0, out: "a transcript\n", err: "" };
      return { code: 0, out: JSON.stringify({ deletedCount: 1, agentIds: [id] }), err: "" };
    },
  });
  eq(JSON.stringify(sequence), JSON.stringify(["logs", "delete"]), "the export runs BEFORE the delete — a hard delete takes the timeline with it");
  eq(outcome.status, "deleted", "  and the runtime is ended");
  eq(outcome.transcript.status, "exported", "  with the transcript reported beside it");

  const withoutFile = await T.reapAgent(id, {
    run: async () => ({ code: 0, out: JSON.stringify({ deletedCount: 1, agentIds: [id] }), err: "" }),
  });
  eq(withoutFile.transcript.status, "skipped", "a caller that wants no transcript spends no CLI call on one");

  const exportFailed = await T.reapAgent(id, {
    transcriptFile: path.join(dir, "R1-C2.txt"),
    run: async (args) => (args[0] === "logs"
      ? { code: 1, out: "", err: "daemon is down" }
      : { code: 0, out: JSON.stringify({ deletedCount: 1, agentIds: [id] }), err: "" }),
  });
  eq(exportFailed.status, "deleted", "a failed export does not veto the delete here");
  eq(exportFailed.transcript.reason, "logs_failed", "  and the loss is named for the caller to weigh");
  rmSync(dir, { recursive: true, force: true });
}

section("assertReapPolicy — absent means ON, because absent is what filled 13.5 GB");
{
  const absent = T.assertReapPolicy(undefined);
  check(absent.ok === true && absent.value.members === "sealed", "an absent policy reaps", JSON.stringify(absent));
  eq(absent.value.keepRounds, 1, "  keeping the round whose evidence is being read right now");
  eq(absent.value.transcripts, true, "  and exporting the timeline before the hard delete");
  eq(T.assertReapPolicy({}).value.members, "sealed", "an empty object is the default too");
  eq(T.assertReapPolicy({ members: "never" }).value.members, "never", "never restores the old behaviour");
  eq(T.assertReapPolicy({ keepRounds: 0 }).value.keepRounds, 0, "keepRounds 0 keeps no finished round alive");
  for (const [value, reason] of [
    [{ members: "maybe" }, "reap_members_invalid"],
    [{ keepRounds: -1 }, "reap_keep_rounds_invalid"],
    [{ keepRounds: 11 }, "reap_keep_rounds_invalid"],
    [{ keepRounds: "2" }, "reap_keep_rounds_invalid"],
    [{ transcripts: "yes" }, "reap_policy_invalid"],
    [[], "reap_policy_invalid"],
    [null, "reap_policy_invalid"],
    [3, "reap_policy_invalid"],
  ]) {
    const r = T.assertReapPolicy(value);
    eq(r.ok, false, `a present ${JSON.stringify(value)} policy is refused`);
    eq(r.reason, reason, `  by the reason ${reason}`);
  }
}

// ---------------------------------------------------------------- D4: the ledger cannot lose a grant

// THE DEFECT. noteLaunchGranted was a read-modify-write of one JSON document through a temporary
// file and a rename, and it swallowed every failure and returned 0. On Windows a rename over an
// existing file transiently fails — a scanner or an indexer holding the destination open — so a
// grant that had already been recorded was silently dropped when the NEXT grant's rename failed.
// The full suite failed on one invocation in four with "two fresh grants are both counted — got
// 768, want 1280", and the underlying loss reproduced at about one in four hundred raw iterations.
//
// Retrying the rename would only make it rarer. What makes it IMPOSSIBLE is that no operation here
// rewrites another grant's record: one line appended per grant, and the only writer that touches an
// existing line is the pruner, which drops nothing that has not already expired.
section("D4 — a recorded grant cannot be lost by a later write failing");
{
  const file = path.join(os.tmpdir(), "committee-test-ledger-d4.json");
  rmSync(file, { force: true });

  // The exact sequence that failed, five hundred times over. A single green run was never evidence
  // for this defect: the loss was non-deterministic, so the proof has to be a loop.
  const ITERATIONS = 600;
  let wrong = 0;
  let firstWrong = null;
  for (let i = 0; i < ITERATIONS; i++) {
    rmSync(file, { force: true });
    const now = Date.now();
    T.noteLaunchGranted(768, { file, now });
    T.noteLaunchGranted(512, { file, now });
    const got = T.readInFlightMb({ file, now });
    if (got !== 1280) {
      wrong += 1;
      if (firstWrong === null) firstWrong = { i, got };
    }
  }
  eq(wrong, 0, `${ITERATIONS} runs of the sequence that used to lose a grant, and not one loss`, firstWrong ? JSON.stringify(firstWrong) : "");

  // The structural proof, which no number of iterations can give: make the SECOND write fail
  // outright and the first grant is still there. Under the read-modify-write this was impossible —
  // the failing operation was the same operation that rewrote the surviving grant.
  rmSync(file, { force: true });
  const now = Date.now();
  eq(T.noteLaunchGranted(768, { file, now }).ok, true, "the first grant is recorded");
  const refused = T.noteLaunchGranted(512, {
    file,
    now,
    append: () => { const e = new Error("EPERM: operation not permitted, open"); e.code = "EPERM"; throw e; },
  });
  eq(refused.ok, false, "a write that cannot be made is REPORTED, not swallowed");
  eq(refused.reason, "grant_unrecorded", "  by name, so a caller can say the ledger is short");
  eq(T.readInFlightMb({ file, now }), 768, "  and the grant already on disk is untouched by the failure");

  // A torn line costs its own grant and nothing else. One bad character used to cost every grant in
  // the file, because the whole document was one JSON.parse.
  appendFileSync(file, '{"at":' + now + ',"mb":25');
  eq(T.readInFlightMb({ file, now }), 768, "a half-written final line loses only itself");
  T.noteLaunchGranted(512, { file, now });
  eq(T.readInFlightMb({ file, now }), 1280, "  and the next grant lands correctly beside it");

  // The retry is belt to the append-only braces: a transient failure that clears is not even a
  // reported failure.
  rmSync(file, { force: true });
  let tries = 0;
  const flaky = T.noteLaunchGranted(768, {
    file,
    now,
    append: (f, line) => {
      tries += 1;
      if (tries < 3) { const e = new Error("EPERM"); e.code = "EPERM"; throw e; }
      appendFileSync(f, line);
    },
  });
  eq(flaky.ok, true, "a transient write failure that clears on retry is not a loss at all");
  eq(tries, 3, "  after the retries the append is allowed");
  eq(T.readInFlightMb({ file, now }), 768, "  and the grant is on disk");

  // Every grant of a full window is counted; nothing is dropped by volume.
  rmSync(file, { force: true });
  for (let i = 0; i < 64; i++) T.noteLaunchGranted(100, { file, now: now + i });
  eq(T.readInFlightMb({ file, now: now + 64 }), 6400, "sixty-four grants inside one window are all counted");

  // A prune only ever removes what has already expired, and only after the new grant is durable.
  rmSync(file, { force: true });
  for (let i = 0; i < T.MEMORY_GRANT_MAX_LINES + 5; i++) T.noteLaunchGranted(10, { file, now: now - 120000 });
  T.noteLaunchGranted(768, { file, now });
  eq(T.readInFlightMb({ file, now }), 768, "expired grants are pruned away; the live one survives the prune");
  rmSync(file, { force: true });
}

// ---------------------------------------------------------------- D6: the ledger charges once

// THE DEFECT, measured on this host with no limits.json: free 7541 MB of 16307, a 3072 MB floor and
// a 768 MB claude reserve, each launch really costing 250 MB. The ledger charged the FULL reserve on
// top of the resident set the launch was already showing in freemem, for sixty seconds, with no cap
// on how many grants could stack — so the fifth launch inside the window was refused `memory_low`
// with 6541 MB genuinely free. An accounting that refuses launches with 6.5 GB free is worse than
// no accounting.
section("D6 — a grant is charged once, not twice: what freemem already shows is not still owed");
{
  const MB = 1024 * 1024;
  const file = path.join(os.tmpdir(), "committee-test-ledger-d6.json");
  rmSync(file, { force: true });
  const limits = T.readMemoryLimits({ env: {}, file: path.join(os.tmpdir(), "no-such-limits.json") });
  const TOTAL = 16307;

  const base = Date.now();
  const REAL_COST = 250;
  const granted = [];
  let refusedAt = null;
  for (let i = 0; i < 8; i++) {
    const now = base + i * 1000;
    const freeMb = 7541 - REAL_COST * i;
    const gate = T.assertMemoryHeadroom({
      provider: "claude",
      freeBytes: freeMb * MB,
      totalBytes: TOTAL * MB,
      limits,
      providers: {},
      inFlightMb: T.readInFlightMb({ file, now, freeMb }),
    });
    if (gate.ok) {
      granted.push({ freeMb, debt: gate.inFlightMb });
      T.noteLaunchGranted(gate.reserveMb, { file, now, freeMb });
    } else if (refusedAt === null) {
      refusedAt = { freeMb, debt: gate.inFlightMb, usableMb: gate.usableMb, requiredMb: gate.requiredMb };
      break;
    }
  }

  eq(granted.length, 5, "five launches fit inside the grace window where the old ledger allowed four");
  eq(granted[4].freeMb, 6541, "  the fifth is the one the double charge refused, at 6541 MB free");
  eq(granted[4].debt, 2072, "  and it is judged against 2072 MB still owed, not the 3072 the old sum charged");
  check(refusedAt !== null, "a refusal still comes");
  eq(refusedAt.freeMb, 6291, "  once the outstanding reserves genuinely would breach the floor");
  eq(refusedAt.requiredMb, 3840, "  against the same 3840 MB a claude launch needs");

  // The subtraction itself, isolated: a promise that freemem has already shown is no longer owed.
  rmSync(file, { force: true });
  const now = base + 100000;
  T.noteLaunchGranted(768, { file, now, freeMb: 7541 });
  eq(T.readInFlightMb({ file, now, freeMb: 7541 }), 768, "the instant a launch is granted the whole reserve is owed");
  eq(T.readInFlightMb({ file, now, freeMb: 7291 }), 518, "  250 MB of it having arrived leaves 518 owed");
  eq(T.readInFlightMb({ file, now, freeMb: 6773 }), 0, "  and the promise is paid off exactly when it has fully materialised");
  eq(T.readInFlightMb({ file, now, freeMb: 6000 }), 0, "  never going negative into a credit for memory somebody else spent");

  // Memory freed inside the window — an agent exiting — must not become extra debt.
  eq(T.readInFlightMb({ file, now, freeMb: 9000 }), 768, "a rise in free memory does not inflate the debt");

  // Without a reading, the conservative answer: the plain sum. This is the shape the old callers
  // used, and it is what the existing ledger checks above assert.
  eq(T.readInFlightMb({ file, now }), 768, "with no free reading to compare against, the whole reserve is still counted");

  // And the wait plumbs the reading through, so the correction is live rather than theoretical.
  rmSync(file, { force: true });
  let chargedFree = null;
  await T.awaitMemoryHeadroom({
    provider: "claude",
    limits,
    attempts: 1,
    read: () => ({ freeBytes: 9000 * MB, totalBytes: TOTAL * MB }),
    inFlight: ({ freeMb }) => { chargedFree = freeMb; return 0; },
    grant: (mb, opts) => ({ ok: true, seen: opts.freeMb }),
    sleepFn: async () => {},
    providers: {},
  });
  eq(chargedFree, 9000, "the free reading the gate used is the one the ledger is asked about");

  // A ledger write that cannot be made is surfaced on the result rather than hidden.
  const short = await T.awaitMemoryHeadroom({
    provider: "claude",
    limits,
    attempts: 1,
    read: () => ({ freeBytes: 9000 * MB, totalBytes: TOTAL * MB }),
    inFlight: () => 0,
    grant: () => ({ ok: false, reason: "grant_unrecorded", detail: "EPERM" }),
    sleepFn: async () => {},
    providers: {},
  });
  eq(short.ok, true, "a launch the gate approved still proceeds when the ledger cannot be written");
  eq(short.ledger, "unrecorded", "  but the answer says the ledger is short, rather than pretending it is not");
  rmSync(file, { force: true });
}

// ---------------------------------------------------------------- provider families

section("provider families — an extends provider is the same provider");
{
  const providers = { "codex-sub": { extends: "codex" }, "claude-next": { extends: "claude" }, loop: { extends: "loop" }, a: { extends: "b" }, b: { extends: "a" } };
  eq(T.providerFamily("codex-sub", { providers }), "codex", "codex-sub is the codex family");
  eq(T.providerFamily("codex", { providers }), "codex", "a built-in provider is its own family");
  eq(T.providerFamily("copilot", { providers }), "copilot", "an id with no entry is its own family");
  eq(T.providerFamily("loop", { providers }), "loop", "a self-referencing entry terminates");
  eq(T.providerFamily("a", { providers }), "a", "a cycle terminates at the first repeat");
  check(T.sameProviderFamily("codex-sub", "codex", { providers }), "codex-sub and codex share a provider family for Committee disclosure");
  check(!T.sameProviderFamily("codex-sub", "claude-next", { providers }), "codex-sub and claude-next are different");
  check(!T.sameProviderFamily("", "", { providers }), "two empty ids are not a match");
  eq(T.providerFamily("codex-sub", { providers: {} }), "codex-sub", "without config an id stands alone");
  check(typeof T.readPaseoProviders("D:\nowhere") === "object", "a missing config reads as no providers, never a throw");
}

section("permission policy — approve unless it would damage the machine");
{
  for (const cmd of [
    "rm -rf /",
    "rm -rf ~",
    'rm -fr "C:/"',
    "Remove-Item -Recurse -Force C:\\",
    "Remove-Item -Recurse -Force $env:USERPROFILE",
    "rd /s /q C:\\",
    "del /f /s /q C:\\*",
    "format D:",
    "diskpart",
    "reg delete HKLM\\Software\\Foo /f",
    "shutdown /s /t 0",
    "dd if=/dev/zero of=/dev/sda",
  ]) {
    check(T.isDestructiveRequest(cmd), `destructive: ${cmd}`);
  }
  for (const cmd of [
    "rm -rf node_modules",
    "rm -rf ./dist build",
    "Remove-Item -Recurse -Force .\\out",
    "git checkout -- data/catalog.json",
    "npm test",
    'Edit {"file_path":"C:\\\\Users\\\\me\\\\repo\\\\.git\\\\info\\\\exclude"}',
  ]) {
    check(!T.isDestructiveRequest(cmd), `not destructive: ${cmd}`);
  }

  const calls = [];
  const fakeRun = async (args) => {
    calls.push(args.join(" "));
    if (args[0] === "permit" && args[1] === "ls") {
      return {
        code: 0,
        err: "",
        out: JSON.stringify([
          { id: "safe1", agentId: "A", name: "Bash", description: "Run tests", input: { command: "npm test" } },
          { id: "bad1", agentId: "A", name: "Bash", description: "Wipe", input: { command: "rm -rf /" } },
          { id: "other", agentId: "B", name: "Bash", description: "x", input: { command: "ls" } },
        ]),
      };
    }
    return { code: 0, out: "", err: "" };
  };
  const decision = await T.resolvePendingPermissions("A", { run: fakeRun });
  eq(JSON.stringify(decision.allowed.map((a) => a.id)), '["safe1"]', "a safe request of that agent is allowed");
  eq(JSON.stringify(decision.held.map((h) => h.id)), '["bad1"]', "a destructive request stays pending");
  check(!calls.some((c) => c.includes("bad1") || c.includes(" B ")), "nothing is allowed for the destructive request or another agent");

  const fake = makeFakePaseo();
  const dir = path.join(fake.dir, "auto-permit");
  mkdirSync(dir, { recursive: true });
  try {
    await withEnvironment(
      {
        PASEO_CLI: fake.cli,
        FAKE_PASEO_MODE: "fast",
        FAKE_PASEO_STATE: path.join(dir, "state"),
        FAKE_PASEO_INSPECT_SEQUENCE: "permission,permission,permission,permission",
        FAKE_PASEO_COMPLETE_FILE: undefined,
      },
      async () => {
        const file = path.join(dir, "out.md");
        let answered = 0;
        const timer = setTimeout(() => {
          writeFileSync(file, "# done\n");
          writeFileSync(`${file}.done`, "");
        }, 600);
        try {
          const state = await T.awaitCompletion({
            file,
            stubMarker: "<!-- stub",
            agentId: "fake-agent",
            deadlineMs: Date.now() + 5000,
            progressDir: dir,
            pollMs: 5,
            permissionGraceMs: 100,
            onPermission: async () => {
              answered++;
              return { allowed: [{ id: "x" }], held: [] };
            },
          });
          eq(state, "complete", "an answered permission never becomes blocked_on_permission");
          check(answered > 0, "the permission handler was asked");
        } finally {
          clearTimeout(timer);
        }
      },
    );
  } finally {
    fake.cleanup?.();
  }
}

// ---------------------------------------------------------------- report

console.log(
  `\n${failures === 0 ? `all ${checks} transport checks passed` : `${failures} of ${checks} check(s) failed`}`,
);
console.log(
  "\nFixtures were captured with: paseo run --json / paseo inspect <id> --json /" +
    " paseo ls --json. Recapture them if the CLI output changes.",
);
process.exit(failures === 0 ? 0 : 1);
