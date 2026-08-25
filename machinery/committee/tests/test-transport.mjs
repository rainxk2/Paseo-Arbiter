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
import { chmodSync, readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { TEST_ROOTS, pathToFileURL } from "./test-roots.mjs";

const HERE = TEST_ROOTS.tests;
const FIX = path.join(HERE, "fixtures-paseo");
const T = await import(pathToFileURL(TEST_ROOTS.transport).href);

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
  check(!!(one[0] && /^[0-9a-f-]{36}$/.test(one[0].id)), "  entries carry a full agent id (the approver matches on this)");
  const permits = T.parseJsonArray(fixture("permit-ls-two.json"));
  eq(permits.length, 2, "two pending permissions parse");
  eq(permits[0].agentId, permits[1].agentId, "  both belong to the same agent");
  check(permits.every((p) => typeof p.name === "string"), "  each names its tool");
  eq(T.parseJsonArray("not json"), null, "garbage is null, not an empty array");
}

// The approver matches `permit ls` entries against `ls` entries by agent id. If those two commands
// ever disagree on id format, nothing is ever approved and every run hangs.
section("approver id matching — permit ls against ls");
{
  const permits = T.parseJsonArray(fixture("permit-ls-two.json"));
  const agents = T.parseJsonArray(fixture("ls-one.json"));
  const shapeOf = (s) => (/^[0-9a-f-]{36}$/.test(s) ? "uuid" : "other");
  eq(shapeOf(permits[0].agentId), "uuid", "permit ls agentId is a full uuid");
  eq(shapeOf(agents[0].id), "uuid", "ls id is a full uuid");
  check(
    shapeOf(permits[0].agentId) === shapeOf(agents[0].id),
    "the two commands agree on id format, so the approver can match them",
  );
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
    eq(T.assertShellSafe(cli, ["run", "x".repeat(2100)]).reason, "command_line_too_long", "an over-long line is rejected");
    // The ceiling is measured on the *quoted* form; a backslash-heavy path grows under quoting.
    const many = Array.from({ length: 60 }, () => "C:\\a\\b\\c\\d\\e\\f\\g\\h\\i\\j\\k\\l\\m\\n\\o\\p\\q\\r\\s\\t");
    eq(T.assertShellSafe(cli, many).reason, "command_line_too_long", "many quoted paths trip the ceiling");
  } else {
    eq(pct.ok, true, "a percent is allowed off Windows, where it is not a metacharacter");
  }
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
console.log(
  "\nFixtures were captured with: paseo run --json / paseo inspect <id> --json /" +
    " paseo ls --json / paseo permit ls --json. Recapture them if the CLI output changes.",
);
process.exit(failures === 0 ? 0 : 1);
