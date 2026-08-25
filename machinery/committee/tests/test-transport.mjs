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

import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(HERE, "fixtures-paseo");
const T = await import(pathToUrl(path.join(os.homedir(), ".committee", "lib", "paseo-transport.mjs")));

function pathToUrl(p) {
  return `file:///${p.replace(/\\/g, "/")}`;
}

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
  const marks = path.join(os.homedir(), ".committee", "spawn-marks");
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
  eq(T.parseDuration("nonsense"), 45 * 60000, "nonsense falls back to the default rather than NaN");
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
