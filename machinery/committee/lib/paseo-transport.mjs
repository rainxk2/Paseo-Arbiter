// Shared Paseo transport for the committee, orchestration, and loop runners.
//
// Everything in this file was paid for in a live failure. Nothing here is a preference. It lives in
// one place because it was previously copied, and the copy immediately drifted: the argument guard
// was added to the committee runner and silently missing from the orchestration one.
//
// Imported by absolute path from `~/.committee/lib/`, so a skill installed into several provider
// homes still shares exactly one copy.

import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export const committeeHome = () => process.env.COMMITTEE_HOME || path.join(homedir(), ".committee");

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- provider families

// Paseo lets a provider `extends` another — `codex-sub` is Codex behind a subscription login where
// `codex` is Codex behind an API key. Every rule that asks "is this the same provider?" — a
// cross-review must not reuse the first reviewer's, two committee seats on one provider lose their
// decorrelation — cares about the family, not the id: the same model on a different bill is not a
// second opinion. The family is the root of the `extends` chain in ~/.paseo/config.json; an id with
// no entry is its own family.
export function readPaseoProviders(home = process.env.PASEO_HOME || path.join(homedir(), ".paseo")) {
  try {
    const cfg = JSON.parse(readFileSync(path.join(home, "config.json"), "utf8"));
    const providers = cfg && cfg.agents && cfg.agents.providers;
    return providers && typeof providers === "object" && !Array.isArray(providers) ? providers : {};
  } catch {
    return {};
  }
}

export function providerFamily(id, { providers = readPaseoProviders() } = {}) {
  let current = typeof id === "string" ? id.trim() : "";
  const seen = new Set();
  while (current && !seen.has(current)) {
    seen.add(current);
    const entry = providers[current];
    const base = entry && typeof entry === "object" && typeof entry.extends === "string" ? entry.extends.trim() : "";
    if (!base) break;
    current = base;
  }
  return current;
}

export function sameProviderFamily(a, b, options = {}) {
  const fa = providerFamily(a, options);
  const fb = providerFamily(b, options);
  return !!fa && fa === fb;
}

// ---------------------------------------------------------------- CLI resolution

export function resolvePaseo() {
  if (process.env.PASEO_CLI && existsSync(process.env.PASEO_CLI)) return process.env.PASEO_CLI;
  const candidates =
    process.platform === "win32"
      ? [
          path.join(process.env.LOCALAPPDATA || "", "Programs", "Paseo", "resources", "bin", "paseo.cmd"),
          path.join(homedir(), ".local", "bin", "paseo.cmd"),
        ]
      : [
          "/Applications/Paseo.app/Contents/Resources/bin/paseo",
          path.join(homedir(), ".local", "bin", "paseo"),
          "/usr/local/bin/paseo",
        ];
  for (const c of candidates) if (c && existsSync(c)) return c;
  throw new TransportError("paseo_cli_missing", "Could not resolve the paseo CLI. Set PASEO_CLI.");
}

export class TransportError extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

/**
 * Resolve the executable and internal JavaScript entry points used by the fast-launch bridge.
 *
 * `paseo.cmd` is deliberately not used for this path: on Windows it would put the payload on a
 * cmd.exe command line. The installed CLI always sits at `<install>/resources/bin/paseo[.cmd]`,
 * so the runtime pieces can be derived without searching a second installation or guessing a
 * version-specific location. The client/helper files live inside the asar and are checked by the
 * in-runtime entry after Electron has installed its asar filesystem hooks.
 */
export function resolvePaseoRuntime(input = {}) {
  const options = typeof input === "string" ? { cliPath: input } : input || {};
  const exists = options.existsSync ?? existsSync;
  const platform = options.platform ?? process.platform;
  const rawCli = options.cliPath ?? options.cli ?? resolvePaseo();
  const cli = path.resolve(String(rawCli));

  if (!exists(cli)) {
    throw new TransportError("paseo_cli_missing", `Resolved paseo CLI does not exist: ${cli}`);
  }

  const binRoot = path.dirname(cli);
  const resources = path.dirname(binRoot);
  const installRoot = path.dirname(resources);
  const exe = platform === "win32"
    ? path.join(installRoot, "Paseo.exe")
    : platform === "darwin"
      ? path.join(path.dirname(resources), "MacOS", "Paseo")
      : path.join(installRoot, "Paseo");
  const asar = path.join(resources, "app.asar");
  const runner = path.join(resources, "app.asar.unpacked", "dist", "daemon", "node-entrypoint-runner.js");
  const cliPackageRoot = path.join(asar, "node_modules", "@getpaseo", "cli");
  const client = path.join(cliPackageRoot, "dist", "utils", "client.js");
  const resolveRunWorkspace = path.join(cliPackageRoot, "dist", "commands", "agent", "run.js");
  const buildWorkspaceSource = path.join(cliPackageRoot, "dist", "commands", "workspace", "create.js");

  const required = [
    [exe, "paseo_runtime_executable_missing", "Paseo executable"],
    [runner, "paseo_runtime_runner_missing", "Paseo node entrypoint runner"],
    [asar, "paseo_runtime_cli_root_missing", "Paseo app.asar CLI root"],
  ];
  for (const [target, reason, label] of required) {
    if (!exists(target)) {
      throw new TransportError(reason, `${label} does not exist: ${target}`);
    }
  }

  return {
    cli,
    exe,
    runner,
    asar,
    // `cliRoot` is the asar root used by all bundled CLI imports. Keep the package root and
    // individual pinned internals alongside it so callers cannot reconstruct a different path.
    cliRoot: asar,
    cliPackageRoot,
    client,
    resolveRunWorkspace,
    buildWorkspaceSource,
    resources,
    installRoot,
  };
}

// ---------------------------------------------------------------- argument safety

// On Windows the CLI is a .cmd, which Node can only launch through a shell — and `shell: true`
// concatenates arguments with no escaping at all. An unquoted multi-word argument is split by
// cmd.exe, which once delivered a bare judgement id as an entire member prompt.
export function winQuote(value) {
  const s = String(value);
  return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`;
}

// Guard the whole argument vector, not the prompt alone. Moving one argument into a file would
// still leave --model, --mode, --cwd and --title crossing cmd.exe. Reject rather than extend the
// quoting: winQuote implements the argv rule correctly and cannot be made to cover shell
// metacharacters.
//
// Newlines are rejected everywhere — a single-line prompt is a protocol invariant, not only a
// Windows constraint. Percent expansion and the length ceiling are cmd.exe behaviours and are
// checked on Windows only, where a POSIX path containing `%` is legitimate and ARG_MAX is millions.

// The wall this ceiling stands back from is 7919 characters, measured. It is NOT cmd.exe's
// documented 8191: two expansions sit between the string measured below and the one that breaks.
//
//   1. `shell: true` makes Node run `cmd.exe /d /s /c "<line>"` — a fixed +39 characters.
//   2. The Windows CLI is a .cmd whose last line re-expands `%*`, building a NEW line in which our
//      `"<cli>" ` (68 chars) has become a 340-character prefix naming Paseo.exe, the node
//      entrypoint runner and the CLI entry. Net +272, and invisible to the caller.
//
// 8191 applies to both lines and the batch line is the binding one, so in the units measured below
// the wall is 8191 − 340 + 68 = 7919. Verified by execution against a replica shim: 7919 launches
// with an argv identical to what was sent; 7920 dies with exit 255 "The input line is too long."
// Nothing truncates silently — the target either runs intact or never starts — so this ceiling buys
// a named `command_line_too_long` instead of a cryptic exit 255. It is a diagnosis feature, not a
// corruption guard, which is the argument against paying for margin with refused launches.
//
// The wall moves 2 characters per character of install-path depth (the resources directory appears
// three times in the expanded prefix and the CLI path once here) and 1:1 with vendor growth in that
// last line. MAX_PATH caps a Windows path at 260, so the deepest bundled install a resolver can
// return puts this wall at 7529.
//
// resolvePaseo has a SECOND win32 candidate, and it is the lower one. `~/.local/bin\paseo.cmd` is a
// forwarding shim whose last line is `call "<bundled>" %*`, so what is counted here is the short
// fallback path while the line that breaks still carries the bundled install's long expansion. Both
// effects push the same way: it is 7887 on the install measured above, and at the deepest bundled
// install a resolver can return it is 7292 — the worst case any ceiling has to stand below, and the
// bound the tests hold this one to. 7529 was the worst case of one shim, not of the resolver.
//
// 6000 is unchanged by that correction and still stands 1292 below it. Install-path depth cannot
// consume the allowance — MAX_PATH caps the whole path at 260 — and it absorbs nearly 6x growth in
// the shim's last line. The driver's escalation brake no longer scales with the chain at all (it
// names a file rather than carrying the questions), so the launches that grow are the ones a person
// grows by writing a longer prompt, which is where a budget tighter than this ceiling catches them.
// Raising it is a decision, not a fix: the room it buys is not free.
export const MAX_COMMAND_LINE = 6000;

export function assertShellSafe(cli, args) {
  const preview = (s) => (s.length > 120 ? `${s.slice(0, 120)}…` : s);
  for (const a of args) {
    const s = String(a);
    // Checked on the raw element: winQuote passes \r and \n through untouched, so a newline
    // survives quoting and terminates the command line.
    if (/[\r\n]/.test(s)) return { ok: false, reason: "argument_contains_newline", detail: preview(s) };
    if (process.platform === "win32" && s.includes("%")) {
      return { ok: false, reason: "argument_contains_percent", detail: preview(s) };
    }
  }
  if (process.platform === "win32") {
    // Measured on the quoted form, including the CLI path, because quoting can more than double a
    // backslash-heavy Windows path.
    const line = [winQuote(cli), ...args.map(winQuote)].join(" ");
    if (line.length > MAX_COMMAND_LINE) {
      return { ok: false, reason: "command_line_too_long", detail: `${line.length} > ${MAX_COMMAND_LINE}` };
    }
  }
  return { ok: true };
}

/**
 * Validate the persisted fast-mode value at a boundary shared by every runner.
 *
 * `undefined` means the legacy/off state and is valid. `false` is valid and explicitly off. Any
 * present value of another type is rejected so a truthiness check cannot silently enable a bad
 * configuration.
 */
export function assertFastMode(value, field = "fast") {
  if (value === undefined) return { ok: true, enabled: false };
  if (typeof value !== "boolean") {
    return {
      ok: false,
      reason: "fast_mode_not_boolean",
      detail: `${field} must be a boolean when present; got ${typeof value}`,
    };
  }
  return { ok: true, enabled: value };
}

// Alias for callers that prefer validation terminology; both names share one implementation.
export const validateFastMode = assertFastMode;

// The committee round cap. It lives here, not in the seat runner, because two programs act on it:
// the seat runner refuses to open a round above it, and the loop driver scales its judgement
// deadline by it. One range, one default, so the two can never disagree about what "3..10" means.
//
// The default is the floor. Until the operator raises `maxRounds` in seats.json, a judgement still
// has exactly the three rounds it always had.
export const MIN_ROUNDS = 3;
export const MAX_ROUNDS = 10;
export const DEFAULT_MAX_ROUNDS = MIN_ROUNDS;

/**
 * Validate a persisted round cap at a boundary shared by every reader.
 *
 * `undefined` is the legacy state and reads as the default. A present value must be an integer in
 * `MIN_ROUNDS..MAX_ROUNDS`; anything else is refused by name so a cap that is "4" (a string) or 3.5
 * cannot slip through a `>` comparison as if it were a number.
 */
export function assertMaxRounds(value, field = "maxRounds") {
  const range = `${field} must be an integer from ${MIN_ROUNDS} to ${MAX_ROUNDS}`;
  if (value === undefined) return { ok: true, value: DEFAULT_MAX_ROUNDS };
  if (typeof value !== "number" || !Number.isInteger(value)) {
    return {
      ok: false,
      reason: "max_rounds_invalid",
      detail: `${range}; got ${typeof value === "number" ? String(value) : JSON.stringify(value) ?? typeof value}`,
    };
  }
  if (value < MIN_ROUNDS || value > MAX_ROUNDS) {
    return { ok: false, reason: "max_rounds_out_of_range", detail: `${range}; got ${value}` };
  }
  return { ok: true, value };
}

// A directory travels both inside a worker's prompt and as --cwd, so an unsafe one is rejected once
// with a named reason rather than as a per-worker spawn refusal later.
export function isPathShellSafe(dir) {
  return !/[\r\n]/.test(dir) && !(process.platform === "win32" && dir.includes("%"));
}

// The prompt is the whole contract with a worker. If it does not name the exact output path, the
// worker picks its own and the runner waits for a file nobody is writing. A stray `+` in a
// concatenation chain once put the literal text "NaN" where the output path belonged.
export function assertPromptSane(prompt, required = []) {
  for (const needle of required) {
    if (!prompt.includes(needle)) return { ok: false, reason: "prompt_missing_required_text", detail: needle };
  }
  if (/\bNaN\b|\bundefined\b|\[object Object\]/.test(prompt)) {
    return { ok: false, reason: "prompt_interpolation_broken" };
  }
  return { ok: true };
}

// ---------------------------------------------------------------- process

export const LAUNCH_TIMEOUT_GRACE_MS = 1000;

function terminateProcessTree(child, taskkillPath) {
  if (process.platform === "win32") {
    const taskkill = taskkillPath ?? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
    return new Promise((resolve) => {
      execFile(
        taskkill,
        ["/PID", String(child.pid), "/T", "/F"],
        { windowsHide: true },
        (error) => {
          if (error) {
            try {
              child.kill();
            } catch {
              /* the process may have exited while taskkill was starting */
            }
          }
          resolve();
        },
      );
    });
  }

  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      /* the process may have exited while the timeout was firing */
    }
  }
  return Promise.resolve();
}

export function runPaseo(
  args,
  { timeoutMs = 0, timeoutGraceMs = LAUNCH_TIMEOUT_GRACE_MS, taskkillPath } = {},
) {
  return new Promise((resolve) => {
    let cli;
    try {
      cli = resolvePaseo();
    } catch (e) {
      resolve({ code: -1, out: "", err: e.message });
      return;
    }
    const isWin = process.platform === "win32";
    // On Windows the CLI is a .cmd shim, so it needs a shell. Given a file plus an args array under
    // `shell: true`, Node joins them with spaces itself — and, since Node 24, prints DEP0190 into
    // every chain log while doing so. The join is done here instead, from the same winQuote'd
    // pieces, so the command line is byte-for-byte what Node would have built and nothing is
    // concatenated behind our back.
    const child = isWin
      ? spawn([winQuote(cli), ...args.map(winQuote)].join(" "), { shell: true, windowsHide: true, env: process.env })
      : spawn(cli, args, { shell: false, detached: true, windowsHide: true, env: process.env });
    let out = "";
    let err = "";
    let timedOut = false;
    let settled = false;
    let timer = null;
    let graceTimer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      resolve(timedOut ? { ...result, timedOut: true, reason: "launch_timeout" } : result);
    };
    timer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          try {
            Promise.resolve(terminateProcessTree(child, taskkillPath)).catch(() => {
              /* the grace timer below still settles even if the kill attempt fails */
            });
          } catch {
            /* the grace timer below still settles even if the kill attempt throws */
          }
          graceTimer = setTimeout(() => {
            // A surviving grandchild can keep the launcher's stdio pipes open after its parent dies.
            // Release those handles before settling so a failed tree kill cannot keep the caller open.
            child.stdout?.destroy();
            child.stderr?.destroy();
            finish({ code: null, out, err });
          }, timeoutGraceMs);
        }, timeoutMs)
      : null;
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => {
      finish({ code: -1, out, err: String(e.message) });
    });
    child.on("close", (code) => {
      finish({ code, out, err });
    });
  });
}

// Parses the one JSON object a paseo command prints, which is not always the whole of stdout:
// `paseo run` prefixes a line like "Using workspace wks_…".
//
// Slicing from the *last* `{` — the previous implementation — is wrong for any nested object, and
// `paseo inspect --json` is deeply nested: the last brace opens an entry inside `AvailableModes`,
// so the parse either returned `{id, label}` or, more often, null. Two things quietly depended on
// it. `recordWorktree` could never read `Cwd`, so a reviewer was never told where the work was.
// `awaitCompletion` could never read `Status`, so its idle check never fired and every worker that
// failed to produce output was waited on until the full deadline instead of seconds.
export const SPAWN_STAGGER_MS = Number(process.env.COMMITTEE_STAGGER_MS ?? 15000);

/**
 * Keeps two agents of the same provider from booting in the same instant.
 *
 * A provider CLI keeps one state database per home directory, and two of its processes starting
 * together corrupt it: Codex answered `disk I/O error` and the second worker never started. The
 * committee worked around it by staggering its second seat by hand, and an orchestrator running two
 * implementers in parallel had to do the same — after reading in the skill that the runner already
 * did this. It did not. This is that claim, implemented.
 *
 * The mark is a file because the runners are separate processes: two `run-role.mjs` invocations
 * cannot see each other in memory, only on disk. A stale or unreadable mark simply means no wait,
 * which is the same position as never having spawned.
 */
export async function staggerSameProvider(provider, { ms = SPAWN_STAGGER_MS } = {}) {
  if (!provider || ms <= 0) return 0;
  const mark = path.join(committeeHome(), "spawn-marks", `${String(provider).replace(/[^\w.-]/g, "_")}`);
  let waited = 0;
  try {
    mkdirSync(path.dirname(mark), { recursive: true });
    const last = existsSync(mark) ? Number(readFileSync(mark, "utf8").trim()) : 0;
    const since = Date.now() - last;
    if (Number.isFinite(last) && last > 0 && since >= 0 && since < ms) {
      waited = ms - since;
      await sleep(waited);
    }
    writeFileSync(mark, String(Date.now()) + "\n");
  } catch {
    /* the stagger is a courtesy, never a reason to fail a spawn */
  }
  return waited;
}

export function parseJsonObject(text) {
  const trimmed = String(text).trim();
  try {
    const v = JSON.parse(trimmed);
    if (v && typeof v === "object" && !Array.isArray(v)) return v;
  } catch {
    /* fall through: stdout carries more than the object */
  }
  const a = trimmed.indexOf("{");
  const b = trimmed.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  try {
    const v = JSON.parse(trimmed.slice(a, b + 1));
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

// Kept as the old name so callers read the same; the behaviour is now parseJsonObject's.
export const lastJsonObject = parseJsonObject;

export function parseJsonArray(text) {
  const i = text.indexOf("[");
  if (i < 0) return null;
  try {
    const v = JSON.parse(text.slice(i));
    return Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

export function parseDuration(text) {
  const m = /^(\d+)\s*([smh])?$/.exec(String(text).trim());
  const fallback = 45 * 60 * 1000;
  if (!m) return fallback;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  const duration = m[2] === "s" ? n * 1000 : m[2] === "h" ? n * 3600000 : n * 60000;
  return Number.isFinite(duration) && duration > 0 ? duration : fallback;
}

// A recovery lookup must never turn an absent or non-unique label match into a guessed agent id.
// `-g` is required because the default `paseo ls` is directory-scoped, while repeated `--label`
// arguments are an AND filter for the complete dispatch label set.
export async function findAgentByLabels(labels, { timeoutMs = 30000, run = runPaseo } = {}) {
  if (!Array.isArray(labels) || labels.length === 0) return { status: "error", reason: "no_labels" };
  const labelArgs = labels.flatMap((label) => ["--label", label]);
  const result = await run(["ls", "-g", ...labelArgs, "--json"], { timeoutMs });
  if (result && (result.timedOut === true || result.reason === "launch_timeout")) {
    return {
      status: "error",
      reason: "launch_timeout",
      timedOut: true,
      code: result.code,
      err: result.err || "",
    };
  }
  if (result && result.code !== undefined && result.code !== 0) {
    return { status: "error", reason: "ls_failed", code: result.code, err: result.err || "" };
  }
  const matches = parseJsonArray(result && result.out ? result.out : "");
  if (!matches) return { status: "error", reason: "ls_unparsable" };
  if (matches.length === 0) return { status: "none", agent: null };
  if (matches.length > 1) return { status: "ambiguous", agent: null, agents: matches };
  return { status: "found", agent: matches[0] };
}

// ---------------------------------------------------------------- permission policy

// An allow-list is deliberately absent. It used to refuse anything outside a list, but that list
// bought no safety and cost whole runs. It bought nothing because it already contained the shell
// tools, so a worker that wanted to do damage never needed a tool the list withheld — and because a
// worker running in a permissive Paseo mode is never asked in the first place, so the list only ever
// saw the requests that happened to surface. It cost runs because one unlisted tool name deadlocked a
// worker until its round timed out, and there is no bounded list of tool names to get right: the list
// was extended for shell tools after an eleven-minute stall, then for edit tools after a reviewer
// blocked forever trying to write its own `.done` sentinel, and a chain still stalled on tools that
// were never enumerated at all.
//
// What actually constrains a worker is structural: its working directory, the reviews, the diff, and
// the repository cleanliness check. Those hold whether or not a request was refused. Every runner
// uses a non-interactive mode; if an agent reaches `permission` anyway, the shared grace window turns
// it into the named `blocked_on_permission` failure instead of waiting indefinitely.

// ---------------------------------------------------------------- completion

// Completion is read from the filesystem, never from a launcher's report. A worker is finished when
// its output file is non-empty, is not the stub, and its `.done` sentinel exists.
export function outputState(file, stubMarker) {
  if (!existsSync(file)) return "missing";
  let body = "";
  try {
    body = readFileSync(file, "utf8");
  } catch {
    return "missing";
  }
  if (!body.trim()) return "missing";
  if (stubMarker && body.trimStart().startsWith(stubMarker)) return "stub";
  if (!existsSync(`${file}.done`)) return "stub";
  return "complete";
}

// The newest modification time anywhere under a directory, used as the definition of progress.
//
// An agent's own status cannot answer "is this still going?". An agent that launches a background
// command and ends its turn to wait for the notification reports **idle** — legitimately, and for
// as long as that command runs. A live arbiter did exactly that: it started a committee round in
// the background, went idle, and a driver that read idle as "finished without producing anything"
// failed the chain seventy-five seconds in, while the judgement went on to complete perfectly.
//
// The filesystem is the honest signal, and it is the one this whole design already trusts: work in
// progress writes files. Idle plus nothing written for a long while is stuck; idle plus a directory
// that keeps changing is an agent waiting on something that is still running.
export function newestMtimeUnder(dir, depth = 4) {
  let newest = 0;
  const walk = (d, left) => {
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (left > 0) walk(p, left - 1);
        continue;
      }
      try {
        const m = statSync(p).mtimeMs;
        if (m > newest) newest = m;
      } catch {
        /* vanished between readdir and stat */
      }
    }
  };
  walk(dir, depth);
  return newest;
}

// Tracks whether a directory has changed since the last check, so a caller can tell a stalled agent
// from a waiting one without asking the agent.
export function makeProgressWatcher(dir) {
  let newest = newestMtimeUnder(dir);
  let changedAt = Date.now();
  return {
    // Returns milliseconds since anything under the directory last changed.
    sinceChange() {
      const now = newestMtimeUnder(dir);
      if (now > newest) {
        newest = now;
        changedAt = Date.now();
      }
      return Date.now() - changedAt;
    },
  };
}

// How long an agent may be idle with nothing written before it is considered stuck. Generous
// because a background committee round can legitimately produce nothing for minutes.
export const IDLE_GRACE_MS = 10 * 60 * 1000;

// Reads an agent's state from `paseo inspect --json`.
//
// Returned as a pair because "no status" has three different causes that must not be conflated.
// `paseo inspect` on a missing agent answers with a perfectly valid JSON object — `{"error":{...}}`
// — so a caller that only looks for `Status` sees undefined, decides the agent is merely not idle
// yet, and waits for a deleted agent until its deadline expires.
/**
 * Reads an agent's state document, as text for `readAgentState` or `parseJsonObject` to parse.
 *
 * A failing `paseo inspect` prints its `{"error":...}` object to **stderr** and leaves stdout empty
 * (measured on 0.5.1, exit code 1). Every caller here used to read `.out` alone, so a missing agent
 * came back as `unparsable` rather than `INSPECT_FAILED`. Liveness still fenced the agent — both
 * count as an error — but it could no longer say why, and `recordWorktree` silently skipped writing
 * the marker the reviewer needs to find the change. Losing the reason is how the expensive bugs in
 * this system have always started, so read whichever stream actually carried the document.
 */
export async function inspectAgent(agentId, { timeoutMs = 60000, run = runPaseo } = {}) {
  const r = await run(["inspect", agentId, "--json"], { timeoutMs });
  return r.out.trim() ? r.out : r.err;
}

export function readAgentState(text) {
  const o = parseJsonObject(text);
  if (!o) return { status: null, error: "unparsable" };
  if (o.error) return { status: null, error: String(o.error.code || o.error.message || "error") };
  const s = o.Status || o.status;
  return typeof s === "string" ? { status: s, error: null } : { status: null, error: "no_status" };
}

// `paseo run` may return the moment its agent raises a permission request, with status "permission".
// Runners use non-interactive modes, so no local approver is expected to clear it; a request that
// persists through the grace window is terminal and becomes `blocked_on_permission`.
export const PERMISSION_GRACE_MS = 15 * 1000;

export async function awaitCompletion({
  file,
  stubMarker,
  agentId,
  deadlineMs,
  progressDir,
  pollMs = 3000,
  permissionGraceMs = PERMISSION_GRACE_MS,
}) {
  const settle = async (fallback = null) => {
    await sleep(2000); // a sentinel written moments before the turn ended
    const s = outputState(file, stubMarker);
    if (s === "complete") return "complete";
    if (fallback) return fallback;
    return s === "stub" ? "stub_only" : "no_output";
  };
  // Progress is measured where the worker writes, which is its output file's directory unless the
  // caller names a wider one.
  const watcher = makeProgressWatcher(progressDir || path.dirname(file));
  let errors = 0;
  let permissionSince = null;
  while (Date.now() < deadlineMs) {
    if (outputState(file, stubMarker) === "complete") return "complete";
    const { status, error } = readAgentState(await inspectAgent(agentId));
    if (status === "permission") {
      if (permissionSince === null) permissionSince = Date.now();
      if (Date.now() - permissionSince >= permissionGraceMs) return settle("blocked_on_permission");
    } else {
      permissionSince = null;
    }
    // Idle alone proves nothing: an agent that launched a background command and ended its turn to
    // wait for it is idle for the whole of that command. Only idle *and* nothing written for the
    // grace window means stuck.
    if (status === "idle" && watcher.sinceChange() > IDLE_GRACE_MS) return settle();
    if (error) {
      // A single failure can be a transient — the daemon busy, the command killed by its timeout.
      // Two in a row means the agent is genuinely unreachable, and waiting out the deadline for an
      // agent that no longer exists is the slowest possible way to learn nothing.
      if (++errors >= 2) return settle();
    } else {
      errors = 0;
    }
    await sleep(pollMs);
  }
  return "timeout";
}
