// Shared Paseo transport for the committee, orchestration, and loop runners.
//
// Everything in this file was paid for in a live failure. Nothing here is a preference. It lives in
// one place because it was previously copied, and the copy immediately drifted: the argument guard
// was added to the committee runner and silently missing from the orchestration one.
//
// Imported by absolute path from `~/.committee/lib/`, so a skill installed into several provider
// homes still shares exactly one copy.

import { execFile, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { freemem, homedir, totalmem } from "node:os";
import path from "node:path";

export const committeeHome = () => process.env.COMMITTEE_HOME || path.join(homedir(), ".committee");

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- provider families

// Paseo lets a provider `extends` another — a second Codex profile can use a different login,
// and its credentials depend on that machine's CODEX_HOME. Every rule that asks "is this the same
// provider?" — a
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
  const daemonTarget = path.join(cliPackageRoot, "dist", "utils", "daemon-target.js");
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
    daemonTarget,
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

// ---------------------------------------------------------------- memory brake

// A machine that runs out of memory does not fail one launch; it fails everything at once. The
// night this was written for, 561 runtime processes held 13.5 GB of 15.9 GB while the daemon
// reported `withActiveForegroundTurn: 0` — nothing working at all. Free memory reached 0.8 GB and
// every allocation on the box started failing: eighteen runtimes died fail-fast, two different
// runtimes reported that they could not allocate a heap, and `git status` could not run. The
// machinery answered each of those deaths by RETRYING, which spawned a new agent beside the dead
// one that was still resident: 83 of that run's 200 agents were retries.
//
// This is the one guard here that needs no bookkeeping about agents. It never asks how many exist,
// who owns them, or which process belongs to which id — none of which Paseo exposes. It asks one
// question at the only moment that matters, immediately before a launch: is there room for this
// one?
//
// What it reads: on Windows `os.freemem()` is `GlobalMemoryStatusEx().ullAvailPhys` — AVAILABLE
// physical memory, which counts the standby cache the OS reclaims on demand, not the free list.
// Measured here: freemem 7134 MB against `\Memory\Available MBytes` 7071, while `\Memory\Free &
// Zero Page List` was 1429. A brake built on the free list would refuse launches on a healthy
// machine holding 5.5 GB of reclaimable cache, and it is availability the incident was measured in.
const MB = 1024 * 1024;

// The floor is what must still be free AFTER the launch under consideration.
//
// 3072, not 2048. A 2 GB floor engages at about 13.5 GB resident, which is where the freeze
// happened — the brake caps accumulation, it does not prevent it, so the cap has to sit above the
// cliff by more than the drift it cannot see. Two things spend the margin with no launch at all:
// agents already resident keep growing through their turns (thirty runtimes drifting 50 MB each is
// 1.5 GB), and this guard deliberately cannot see that; and the recovery mechanism itself needs
// memory — reaping spawns a process and the daemon must service it, and at 0.8 GB free nothing on
// that box could fork. A floor set too low disables its own reaper and the brake becomes a one-way
// ratchet into the freeze it exists to prevent.
//
// The percentage is the same rule for a machine this was not measured on: taking the max of the two
// lets the absolute bind here (max(3072, 2446) on 16 GB) and the fraction bind above ~20 GB, where
// a constant tuned to one machine would be far too generous. This file is deployed to several
// mirrors and travels between machines, so a bare constant was never enough.
export const DEFAULT_MIN_FREE_MB = 3072;
export const DEFAULT_MIN_FREE_PCT = 15;

// What one launch is expected to cost, by provider FAMILY, so the threshold scales with what is
// about to start rather than being one number for a 250 MB process and an 80 MB one. Keyed on the
// family so `codex-sub` costs what codex costs, and a provider added behind a different bill needs
// no table edit.
//
// Measured: claude.exe 170-270 MB each; a codex agent is codex.exe plus a code-mode host plus its
// node MCP servers. The reserve is roughly three times the launch footprint on purpose: what
// matters is the agent's size at the NEXT brake check, not at spawn, and a runtime's resident set
// grows with its context across a 45-minute role. `default` is the claude figure — an unknown
// provider is never priced cheaper than the fattest known one, because a guard that fails open on
// an unfamiliar name is not a guard.
export const DEFAULT_LAUNCH_RESERVE_MB = Object.freeze({ claude: 768, codex: 512, default: 768 });

// Up to 100 seconds of waiting for room. Cheap against a 45-minute role, and short enough that a
// genuinely full machine fails by name instead of hanging the chain. The wait is bounded on
// purpose: memory here is freed only by an agent finishing or by the reaper deleting one, and if
// neither happens a named refusal on a responsive machine is a far better outcome than a stall.
export const MEMORY_BRAKE_ATTEMPTS = 6;
export const MEMORY_BRAKE_POLL_MS = 20000;

// How long a granted launch is counted as debt that freemem cannot see yet. A runtime reaches most
// of its resident set within a minute; counting it beyond that would charge it twice.
export const MEMORY_GRANT_GRACE_MS = 60000;

export const MEMORY_LIMIT_RANGES = Object.freeze({
  minFreeMb: [256, 65536],
  minFreePct: [0, 90],
  attempts: [1, 60],
  pollMs: [1000, 300000],
  grantGraceMs: [0, 600000],
  reserveMb: [0, 65536],
});

/**
 * Validate one persisted memory limit, in the shape assertMaxRounds established: `undefined` is the
 * legacy state and leaves the default in place, and a present value of the wrong type or out of
 * range is refused by name so a "3072" (a string) cannot slip through a `<` comparison as if it
 * were a number.
 */
export function assertMemoryLimit(value, field, min, max) {
  const range = `${field} must be an integer from ${min} to ${max}`;
  if (value === undefined) return { ok: true, value: undefined };
  if (typeof value !== "number" || !Number.isInteger(value)) {
    return {
      ok: false,
      reason: "memory_limit_invalid",
      detail: `${range}; got ${typeof value === "number" ? String(value) : JSON.stringify(value) ?? typeof value}`,
    };
  }
  if (value < min || value > max) {
    return { ok: false, reason: "memory_limit_out_of_range", detail: `${range}; got ${value}` };
  }
  return { ok: true, value };
}

// Deliberately NOT a key in seats.json, roles.json or loop.json. Those three are the operator's
// config row, which a deploy must never write; this is one machine-level fact that all three
// runners share, and splitting it across three per-workflow files invites exactly the drift this
// library exists to prevent. Absent is the normal state and reads as the defaults above, the way an
// absent maxRounds reads as three.
export function memoryLimitsPath() {
  return process.env.COMMITTEE_LIMITS || path.join(committeeHome(), "limits.json");
}

/**
 * Resolve the brake's settings: defaults, then limits.json, then the environment.
 *
 * The two failure modes are split the way this file already splits them. An unreadable file is a
 * warning and the defaults stand — the defaults ARE the designed guard, and failing every launch
 * over a typo in an optional file would be a new way to stop a chain, which is how readPaseoProviders
 * reasons when config.json will not parse. A value that parsed but is wrong is an explicit operator
 * statement, and is refused by name so that nothing silently disables the brake; assertFastMode
 * reasons the same way about a non-boolean.
 *
 * WHICH SURFACE IS LIVE MATTERS. A runner is spawned by an agent, which is a child of the Paseo
 * daemon, so it inherits the environment the daemon was started with — and the machinery is
 * forbidden from restarting the daemon. limits.json is re-read from disk at every launch, so the
 * FILE is the knob that takes effect on a running machine; the variables below are for a hand-run
 * runner, for a machine-wide setting applied before Paseo starts, and for tests.
 */
export function readMemoryLimits({ env = process.env, file = memoryLimitsPath() } = {}) {
  const limits = {
    state: "on",
    minFreeMb: DEFAULT_MIN_FREE_MB,
    minFreePct: DEFAULT_MIN_FREE_PCT,
    reserveMb: { ...DEFAULT_LAUNCH_RESERVE_MB },
    attempts: MEMORY_BRAKE_ATTEMPTS,
    pollMs: MEMORY_BRAKE_POLL_MS,
    grantGraceMs: MEMORY_GRANT_GRACE_MS,
    source: "default",
    warning: null,
    error: null,
  };
  const refuse = (detail, reason = "memory_limit_invalid") => ({ ...limits, error: { reason, detail } });

  let doc = null;
  try {
    if (existsSync(file)) doc = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    limits.warning = `limits_unreadable: ${String((e && e.message) || e)}`.slice(0, 200);
  }
  const m =
    doc && typeof doc === "object" && doc.memory && typeof doc.memory === "object" && !Array.isArray(doc.memory)
      ? doc.memory
      : null;
  if (m) {
    limits.source = "limits";
    for (const key of ["minFreeMb", "minFreePct", "attempts", "pollMs", "grantGraceMs"]) {
      const [min, max] = MEMORY_LIMIT_RANGES[key];
      const r = assertMemoryLimit(m[key], `memory.${key}`, min, max);
      if (!r.ok) return refuse(r.detail, r.reason);
      if (r.value !== undefined) limits[key] = r.value;
    }
    if (m.enabled !== undefined) {
      if (typeof m.enabled !== "boolean") return refuse("memory.enabled must be a boolean when present");
      limits.state = m.enabled ? "on" : "off";
    }
    if (m.reserveMb !== undefined) {
      const [min, max] = MEMORY_LIMIT_RANGES.reserveMb;
      if (typeof m.reserveMb === "number") {
        const r = assertMemoryLimit(m.reserveMb, "memory.reserveMb", min, max);
        if (!r.ok) return refuse(r.detail, r.reason);
        limits.reserveMb = { default: r.value };
      } else if (m.reserveMb && typeof m.reserveMb === "object" && !Array.isArray(m.reserveMb)) {
        const table = { ...DEFAULT_LAUNCH_RESERVE_MB };
        for (const [family, value] of Object.entries(m.reserveMb)) {
          const r = assertMemoryLimit(value, `memory.reserveMb.${family}`, min, max);
          if (!r.ok) return refuse(r.detail, r.reason);
          table[family] = r.value;
        }
        limits.reserveMb = table;
      } else {
        return refuse("memory.reserveMb must be a number or an object of provider-family numbers");
      }
    }
  }

  let envUsed = false;
  for (const [name, key] of [
    ["COMMITTEE_MIN_FREE_MB", "minFreeMb"],
    ["COMMITTEE_MIN_FREE_PCT", "minFreePct"],
    ["COMMITTEE_MEMORY_ATTEMPTS", "attempts"],
    ["COMMITTEE_MEMORY_POLL_MS", "pollMs"],
    ["COMMITTEE_LAUNCH_RESERVE_MB", "reserveMb"],
  ]) {
    const raw = env[name];
    if (raw === undefined || String(raw).trim() === "") continue;
    const text = String(raw).trim();
    const n = Number(text);
    const [min, max] = MEMORY_LIMIT_RANGES[key];
    const r = assertMemoryLimit(Number.isInteger(n) ? n : text, name, min, max);
    if (!r.ok) return refuse(r.detail, r.reason);
    if (key === "reserveMb") limits.reserveMb = { default: r.value };
    else limits[key] = r.value;
    envUsed = true;
  }
  // `refuse` is the operator's hold: stop launching anything, without editing a deployed file and
  // without killing a run in flight. It is also the deterministic refusal the runner tests use, so
  // no test has to fake a memory reading to prove the refusal is plumbed through.
  const state = env.COMMITTEE_MEMORY_BRAKE;
  if (state !== undefined && String(state).trim() !== "") {
    const s = String(state).trim().toLowerCase();
    if (["off", "0", "false", "no"].includes(s)) limits.state = "off";
    else if (["on", "1", "true", "yes"].includes(s)) limits.state = "on";
    else if (["refuse", "hold"].includes(s)) limits.state = "refuse";
    else return refuse(`COMMITTEE_MEMORY_BRAKE must be on, off or refuse; got ${JSON.stringify(String(state))}`);
    envUsed = true;
  }
  if (envUsed) limits.source = limits.source === "default" ? "env" : "limits+env";
  return limits;
}

export function launchReserveMb(provider, { limits = readMemoryLimits(), providers } = {}) {
  const table = limits && limits.reserveMb ? limits.reserveMb : DEFAULT_LAUNCH_RESERVE_MB;
  const family = providerFamily(provider, providers ? { providers } : {});
  const byFamily = family && Object.prototype.hasOwnProperty.call(table, family) ? table[family] : undefined;
  const value = byFamily ?? table.default ?? DEFAULT_LAUNCH_RESERVE_MB.default;
  return Number.isFinite(value) && value >= 0 ? Math.round(value) : DEFAULT_LAUNCH_RESERVE_MB.default;
}

// freemem() cannot see a launch that happened ten seconds ago: the runtime has not finished
// allocating. The three runners are separate processes and cannot see each other in memory, so two
// of them five seconds apart would both read the same free megabytes and both grant. The ledger is
// the same trick as the spawn mark, in the same directory: timestamps and megabytes, no agent ids
// and no pids — nothing that depends on anything Paseo does not expose.
//
// APPEND-ONLY, ONE GRANT PER LINE. The first version of this file was a read-modify-write of a
// single JSON document through a temporary file and a rename, and it LOST GRANTS: on Windows a
// rename over an existing file transiently fails — a scanner or an indexer holding the destination
// open — the catch swallowed it, and the grant vanished. Reproduced at about one loss in four
// hundred iterations, which surfaced as a suite that failed one invocation in four. Retrying the
// rename makes that rarer; it cannot make it impossible, because the operation that records grant B
// is the same operation that rewrites grant A.
//
// So no operation here ever rewrites another grant's record. A line that reached the file cannot be
// removed by a later append failing, by a torn write, or by a crash — the only writer that touches
// an existing line is the pruner, and the pruner only ever drops lines whose grace window has
// already expired. `appendFileSync` opens with O_APPEND and issues a single write far under the
// size the platform commits atomically, so two runners appending at the same moment interleave
// whole lines, never characters.
export function memoryGrantsPath() {
  return path.join(committeeHome(), "spawn-marks", "memory-grants.json");
}

// How many lines the ledger may carry before an append also prunes it. Well above the number of
// grants a machine can hold inside one grace window, so pruning is rare and never in the way.
export const MEMORY_GRANT_MAX_LINES = 256;

// A missing, unreadable or half-written ledger is no known debt. Lines are parsed independently: a
// torn final line costs its own grant and nothing else, where one bad character in the old
// single-document form cost every grant in the file.
function readGrantLines(file, { read = readFileSync } = {}) {
  let text;
  try {
    text = read(file, "utf8");
  } catch {
    return [];
  }
  const grants = [];
  for (const line of String(text).split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let g;
    try {
      g = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!g || typeof g !== "object" || !Number.isFinite(g.at) || !Number.isFinite(g.mb)) continue;
    grants.push(g);
  }
  return grants;
}

/**
 * What the granted launches have committed that freemem cannot see YET — and only that.
 *
 * The first version summed every live grant, which double-charged: it billed a full 768 MB reserve
 * on top of the resident set the launch was already showing in freemem, for the whole grace window,
 * with no cap on how many grants could stack. Measured on this host with no limits.json — 7541 MB
 * free of 16307, a 3072 MB floor and a 768 MB claude reserve, each launch really costing 250 MB —
 * the fifth launch inside the window was refused `memory_low` with 6541 MB genuinely free: 3072 MB
 * of phantom debt against 1000 MB actually spent.
 *
 * The correction is one subtraction. Each grant records the free reading it was JUDGED against, so
 * the earliest live grant's reading is the free level before any of them had materialised. What has
 * materialised since is `earliestFree - freeMb`, and the debt is what was promised less what has
 * already arrived. As the runtimes allocate, freemem falls and the debt falls with it, one megabyte
 * for one megabyte, reaching zero exactly when the promise is paid. Against the same numbers the
 * fifth launch is now granted with 6541 MB free, and the refusal moves to the point where the
 * outstanding reserves genuinely would breach the floor.
 *
 * Clamped at both ends: the drop is never negative — an agent exiting mid-window must not become
 * extra debt — and never larger than what was promised, so another process freeing memory cannot
 * become a credit. Without `freeMb`, which is the shape a caller with no reading uses, it answers
 * the plain sum: the conservative side.
 */
export function readInFlightMb({
  file = memoryGrantsPath(),
  now = Date.now(),
  graceMs = MEMORY_GRANT_GRACE_MS,
  freeMb = null,
} = {}) {
  if (!(graceMs > 0)) return 0;
  let sum = 0;
  let earliestAt = Infinity;
  let earliestFree = null;
  for (const g of readGrantLines(file)) {
    const age = now - g.at;
    if (!(age >= 0 && age < graceMs)) continue;
    sum += g.mb;
    if (g.at < earliestAt) {
      earliestAt = g.at;
      earliestFree = Number.isFinite(g.freeMb) ? g.freeMb : null;
    }
  }
  if (!(sum > 0)) return 0;
  if (!Number.isFinite(freeMb) || earliestFree === null) return Math.round(sum);
  const materialised = Math.min(Math.max(0, earliestFree - freeMb), sum);
  return Math.max(0, Math.round(sum - materialised));
}

/**
 * Record one grant. Returns `{ ok, grants, reason }`, and a failure is REPORTED, never swallowed.
 *
 * The swallow is what made the first version unshippable: a transient filesystem failure dropped an
 * in-flight grant and every caller carried on as though the ledger were complete. The append is now
 * retried against the transient sharing errors, and when it still cannot be written the caller is
 * told, so a launch can say the ledger is short instead of pretending it is not.
 *
 * Pruning is separate, best effort, and structurally safe: it rewrites the file only when it has
 * grown past MEMORY_GRANT_MAX_LINES, only after this grant is already durably appended, and only
 * ever drops lines whose grace window has expired. A failed prune therefore loses nothing — the
 * unpruned file is still exactly correct.
 */
export function noteLaunchGranted(
  mb,
  {
    file = memoryGrantsPath(),
    now = Date.now(),
    graceMs = MEMORY_GRANT_GRACE_MS,
    freeMb = null,
    append = appendFileSync,
    attempts = 4,
  } = {},
) {
  if (!(mb > 0) || !(graceMs > 0)) return { ok: true, grants: 0, skipped: true };
  // Newline-DELIMITED at both ends, not merely newline-terminated. The leading one costs a blank
  // line the reader skips and buys the guarantee that this record can never be glued onto a
  // predecessor that ended mid-character — a torn write, or a process killed between the two halves
  // of a larger append. Without it one damaged tail would take the next grant down with it, which is
  // the class of loss this whole file was rewritten to make impossible.
  const line =
    "\n" +
    JSON.stringify({
      at: now,
      mb: Math.round(mb),
      ...(Number.isFinite(freeMb) ? { freeMb: Math.round(freeMb) } : {}),
    }) +
    "\n";

  let lastError = null;
  for (let attempt = 1; attempt <= Math.max(1, attempts); attempt++) {
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      append(file, line);
      lastError = null;
      break;
    } catch (e) {
      lastError = e;
    }
  }
  if (lastError) {
    return {
      ok: false,
      grants: 0,
      reason: "grant_unrecorded",
      detail: String((lastError && lastError.message) || lastError).slice(0, 200),
    };
  }

  const grants = readGrantLines(file);
  if (grants.length > MEMORY_GRANT_MAX_LINES) {
    try {
      const kept = grants.filter((g) => now - g.at >= 0 && now - g.at < graceMs);
      const temporary = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
      writeFileSync(temporary, kept.map((g) => JSON.stringify(g)).join("\n") + (kept.length ? "\n" : ""));
      renameSync(temporary, file);
    } catch {
      // Nothing is lost by a failed prune: every grant is still on the line it was appended to, and
      // the next append tries again. This is the one swallow left in the ledger, and it is safe
      // because the operation it hides can only ever have removed already-expired entries.
    }
  }
  return { ok: true, grants: grants.length };
}

/**
 * The gate. Pure: every input is a parameter, so a test drives it with numbers rather than with
 * real memory pressure.
 *
 * Refuses by name, the way assertShellSafe does, and carries the arithmetic in `detail` because the
 * next question an operator asks is always "by how much?". `waitable` says whether waiting could
 * change the answer: pressure can, a held brake and a floor this machine can never reach cannot.
 */
export function assertMemoryHeadroom({
  provider = null,
  freeBytes,
  totalBytes,
  limits = readMemoryLimits(),
  inFlightMb = 0,
  providers,
} = {}) {
  if (limits && limits.error) {
    return { ok: false, reason: limits.error.reason, detail: limits.error.detail, waitable: false };
  }
  if (limits.state === "off") {
    return { ok: true, state: "off", skipped: true, provider: provider || null, freeMb: null, reserveMb: 0, requiredMb: 0 };
  }
  const free = Number.isFinite(freeBytes) ? freeBytes : freemem();
  const total = Number.isFinite(totalBytes) ? totalBytes : totalmem();
  const freeMb = Math.floor(free / MB);
  const totalMb = Math.floor(total / MB);
  const reserveMb = launchReserveMb(provider, { limits, providers });
  const floorMb = Math.max(limits.minFreeMb, Math.ceil((totalMb * limits.minFreePct) / 100));
  const requiredMb = floorMb + reserveMb;
  const debtMb = Number.isFinite(inFlightMb) && inFlightMb > 0 ? Math.round(inFlightMb) : 0;
  const usableMb = freeMb - debtMb;
  const facts = {
    state: limits.state,
    provider: provider || null,
    freeMb,
    totalMb,
    inFlightMb: debtMb,
    usableMb,
    floorMb,
    reserveMb,
    requiredMb,
  };

  if (limits.state === "refuse") {
    return {
      ok: false,
      reason: "memory_brake_held",
      detail: "the memory brake is held by the operator (COMMITTEE_MEMORY_BRAKE=refuse)",
      waitable: false,
      ...facts,
    };
  }
  // A floor this machine can never reach is a misconfiguration, not pressure, and waiting cannot
  // produce memory that does not exist. Named separately so that nobody is told to wait for it.
  if (requiredMb > Math.floor(totalMb * 0.9)) {
    return {
      ok: false,
      reason: "memory_floor_unreachable",
      detail: `a launch needs ${requiredMb} MB free (${floorMb} floor + ${reserveMb} reserve) on a ${totalMb} MB machine; lower minFreeMb`,
      waitable: false,
      ...facts,
    };
  }
  if (usableMb < requiredMb) {
    return {
      ok: false,
      reason: "memory_low",
      detail: `${usableMb} MB usable (${freeMb} free less ${debtMb} in flight) is under the ${requiredMb} MB a ${provider || "unknown"} launch needs (${floorMb} floor + ${reserveMb} reserve); wait for running agents to finish rather than launching a replacement`,
      waitable: true,
      ...facts,
    };
  }
  return { ok: true, ...facts };
}

/**
 * The gate with a bounded wait, and the caller's reaper re-run between tries.
 *
 * WHAT THE WAIT CAN AND CANNOT DO. Memory in this system is returned by exactly two acts: an agent
 * finishing and being deleted, and the operating system reclaiming a process that exited. Only the
 * first is anything a runner can cause, and a runner may only delete agents ITS OWN run recorded —
 * a reaper that ranged wider would be a reaper that deletes another run's working agent. So this is
 * the honest account of the wait:
 *
 *   - `onBlocked` is re-run before every sleep, and it is not ceremonial: the reapers it calls
 *     re-inspect liveness and re-read sealed output from the filesystem on each pass, so an agent
 *     of this run that was still working on poll 1 and finished by poll 4 is deleted on poll 4 and
 *     its memory is genuinely returned inside the wait.
 *   - It CANNOT reclaim anything else. On a machine whose pressure comes from other runs, from
 *     agents this run never launched, or from the state the incident produced — everything idle and
 *     resident, nothing of ours left to delete — every poll frees exactly zero, the wait is a
 *     bounded sleep, and the call ends in a named `memory_low` refusal that no later stage retries
 *     automatically. That refusal is the intended outcome: on a responsive machine a named refusal
 *     beats a stall, and it beats launching into 0.8 GB free.
 *
 * The wait is kept, rather than refusing on the first reading, only for the first case. Callers with
 * nothing of their own to reap pass no `onBlocked` and should expect the sleep to be exactly a sleep.
 *
 * `onBlocked` is called inside a try/catch that swallows: a reaper is never a reason to fail the
 * launch itself. A refusal that waiting cannot fix — a held brake, an unreachable floor, a bad limit
 * — returns at once without sleeping.
 */
export async function awaitMemoryHeadroom({
  provider = null,
  limits = readMemoryLimits(),
  attempts,
  pollMs,
  onBlocked = null,
  read = () => ({ freeBytes: freemem(), totalBytes: totalmem() }),
  inFlight = readInFlightMb,
  grant = noteLaunchGranted,
  sleepFn = sleep,
  providers,
} = {}) {
  const tries = Math.max(1, Number.isInteger(attempts) ? attempts : limits.attempts);
  const wait = Number.isInteger(pollMs) ? pollMs : limits.pollMs;
  let waitedMs = 0;
  let used = 0;
  let last = null;
  for (let attempt = 1; attempt <= tries; attempt++) {
    used = attempt;
    const reading = read() || {};
    // The reading goes to the ledger as well as to the gate: the debt a grant still owes is what it
    // promised less what freemem has already shown, and that subtraction needs the current level.
    const freeMbNow = Number.isFinite(reading.freeBytes) ? Math.floor(reading.freeBytes / MB) : null;
    last = assertMemoryHeadroom({
      provider,
      freeBytes: reading.freeBytes,
      totalBytes: reading.totalBytes,
      limits,
      providers,
      inFlightMb: inFlight({ graceMs: limits.grantGraceMs, freeMb: freeMbNow }),
    });
    if (last.ok) {
      // Charge the ledger exactly what this launch was judged against, together with the free level
      // it was judged at, so the next runner can tell a promise that has already materialised from
      // one that has not. A ledger write that fails is REPORTED rather than swallowed: the launch
      // still proceeds — the gate said there is room — but the answer says the ledger is short, so
      // nothing downstream mistakes an under-counted debt for an accurate one.
      if (!last.skipped) {
        const noted = grant(last.reserveMb, { graceMs: limits.grantGraceMs, freeMb: freeMbNow });
        if (noted && noted.ok === false) {
          return { ...last, attempts: used, waitedMs, ledger: "unrecorded", ledgerDetail: noted.detail || noted.reason };
        }
      }
      return { ...last, attempts: used, waitedMs };
    }
    if (!last.waitable || attempt === tries) break;
    if (typeof onBlocked === "function") {
      try {
        await onBlocked({ ...last, attempt, attempts: tries });
      } catch {
        /* a reaper is what can make the wait useful, never a reason to fail the launch itself */
      }
    }
    await sleepFn(wait);
    waitedMs += wait;
  }
  return { ...last, attempts: used, waitedMs };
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

// ---------------------------------------------------------------- runtime reclamation

// A Paseo agent that finishes its turn goes idle and ITS RUNTIME PROCESS STAYS RESIDENT. Measured
// on the night this was written for: 561 processes holding 13.5 GB, 0.8 GB free of 15.9, while the
// daemon reported `withActiveForegroundTurn: 0` — nothing working. `paseo archive` is a soft delete
// and frees none of it; measured twice, at 0 processes and 0 MB reclaimed. `paseo stop` is
// documented as a no-op for an idle agent. `paseo delete` — "interrupt if running, then hard-delete"
// — is the one operation that ends the runtime: measured on a throwaway probe, claude.exe 17 -> 16
// and free memory +0.31 GB.
//
// There is no PID-based alternative to reach for instead. The daemon log never links an agent id to
// a child pid, and two agents on the same model have byte-identical command lines carrying no agent
// id, no cwd and no worktree path. Deleting the record is the only handle on the process.

// `paseo delete` also takes `--all` and `--cwd <path>`, which delete every agent on the machine or
// in a directory. An id of "--all" reaches commander as that option — on win32 through the .cmd
// shim, on POSIX as a literal argv element — and nothing downstream would look unusual: the command
// would exit 0 with a large deletedCount. So the id is checked against a charset before it is ever
// placed in an argument vector, and the check is a whitelist rather than a blacklist of option
// spellings. It rejects a leading dash, whitespace, a newline, a percent sign and every shell
// metacharacter as a side effect.
//
// The eight-character floor is against the other hazard. `paseo delete` resolves a PREFIX, and the
// CLI's own resolver falls back to a partial title match and then to the first of several prefix
// matches. Committee member titles are `Committee jNNN Cn` and orchestration titles share long
// prefixes, so a truncated id is not a failed lookup — it is a successful lookup of the wrong
// agent, hard-deleted. Callers pass the full id their own record kept; this refuses anything that
// could not be one.
export const AGENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,}$/;

export function isReapableAgentId(agentId) {
  return typeof agentId === "string" && AGENT_ID_PATTERN.test(agentId.trim());
}

export const REAP_TIMEOUT_MS = 60000;

// A member's or a role's timeline is minutes of tool calls. The whole of it is already in memory
// once the CLI has printed it, so this bounds the FILE rather than the peak — but an unbounded
// transcript per agent across a ten-round judgement is its own disk problem. The tail is kept
// rather than the head: what a person opens a dead agent's transcript to see is how it ended.
export const TRANSCRIPT_MAX_BYTES = 2 * 1024 * 1024;

/**
 * Ends an agent's runtime. Best effort by contract: it never throws, and an agent that is already
 * gone is SUCCESS, because the only thing a caller wants to know is whether that runtime is still
 * holding memory.
 *
 * Returns `{ status: "deleted" | "gone" | "error", agentId, ... }`. Reasons on error:
 * `not_an_agent_id`, `launch_timeout`, `delete_failed`, `delete_reported_none`,
 * `delete_unparsable`, `delete_target_mismatch`.
 */
export async function deleteAgent(agentId, { timeoutMs = REAP_TIMEOUT_MS, run = runPaseo } = {}) {
  const id = typeof agentId === "string" ? agentId.trim() : "";
  if (!isReapableAgentId(id)) {
    return { status: "error", reason: "not_an_agent_id", agentId: id ? id.slice(0, 60) : null };
  }
  const result = await run(["delete", id, "--json"], { timeoutMs });
  const text = `${(result && result.out) || ""}\n${(result && result.err) || ""}`;
  if (result && (result.timedOut === true || result.reason === "launch_timeout")) {
    return { status: "error", reason: "launch_timeout", agentId: id, code: result.code, err: (result.err || "").slice(0, 400) };
  }
  // Checked before the exit code, because a missing agent exits 1 and a missing agent is exactly
  // the outcome this function is trying to produce. Both wordings the CLI can raise are read as the
  // same answer: it throws AGENT_NOT_FOUND / "No agent found matching: <id>" when the id does not
  // resolve, and wraps a later failure as DELETE_AGENT_FAILED carrying the same sentence.
  if (/\bAGENT_NOT_FOUND\b/i.test(text) || /no agent found matching/i.test(text) || /agent not found/i.test(text)) {
    return { status: "gone", agentId: id };
  }
  if (result && result.code !== 0) {
    return { status: "error", reason: "delete_failed", agentId: id, code: result.code, err: (result.err || "").slice(0, 400) };
  }
  const payload = parseJsonObject(result && result.out ? result.out : "");
  if (!payload || typeof payload.deletedCount !== "number") {
    return { status: "error", reason: "delete_unparsable", agentId: id, err: (result && result.err ? result.err : "").slice(0, 400) };
  }
  // EXIT 0 IS NOT PROOF. Read out of the shipped CLI: a per-agent failure inside `paseo delete` is
  // swallowed into a stderr "Warning: Failed to delete agent …" line and the command still exits 0
  // with deletedCount 0. Trusting the exit code here would report a freed runtime that is in fact
  // still resident, which is the exact class of silent failure this transport exists to refuse.
  if (payload.deletedCount < 1) {
    return { status: "error", reason: "delete_reported_none", agentId: id, err: ((result && result.err) || "").slice(0, 400) };
  }
  const ids = Array.isArray(payload.agentIds) ? payload.agentIds.map(String) : [];
  if (ids.length > 0 && !ids.includes(id)) {
    // The delete already happened; saying so late is still better than recording the wrong id as
    // reaped. A mismatch means a prefix or a title resolved to something else and the id guard's
    // floor was not enough — a fact the caller must stop on, not absorb.
    return { status: "error", reason: "delete_target_mismatch", agentId: id, err: ids.join(",").slice(0, 200) };
  }
  return { status: "deleted", agentId: id };
}

/**
 * Archives a finished agent so it leaves Paseo's active list; its timeline and its worktree stay
 * (only Paseo's separate autoArchive mode removes a worktree). `--force` because a role seals its
 * output before its last turn ends. Best effort: never throws, and an agent that is already
 * archived or gone counts as done.
 *
 * Returns `{ status: "archived" | "already" | "error", agentId, ... }`.
 */
export async function archiveAgent(agentId, { timeoutMs = REAP_TIMEOUT_MS, run = runPaseo } = {}) {
  const id = typeof agentId === "string" ? agentId.trim() : "";
  if (!isReapableAgentId(id)) {
    return { status: "error", reason: "not_an_agent_id", agentId: id ? id.slice(0, 60) : null };
  }
  const result = await run(["archive", id, "--force", "--json"], { timeoutMs });
  const text = `${(result && result.out) || ""}\n${(result && result.err) || ""}`;
  if (result && (result.timedOut === true || result.reason === "launch_timeout")) {
    return { status: "error", reason: "launch_timeout", agentId: id };
  }
  if (/\bAGENT_ALREADY_ARCHIVED\b|already archived|\bAGENT_NOT_FOUND\b|agent not found/i.test(text)) {
    return { status: "already", agentId: id };
  }
  const payload = parseJsonObject(result && result.out ? result.out : "");
  if (result && result.code === 0 && payload && payload.status === "archived") return { status: "archived", agentId: id };
  return { status: "error", reason: "archive_failed", agentId: id, code: result && result.code, err: ((result && result.err) || "").slice(0, 400) };
}

/**
 * Writes an agent's timeline to a file BEFORE anything deletes it.
 *
 * `paseo logs` prints a curated human transcript on stdout. Capture that text without requesting
 * a structured format. `--follow` streams until interrupted
 * and is never passed. `--tail 0` returns nothing at all, so an explicit 0 is honoured only as
 * "write nothing".
 *
 * Returns `{ status: "exported" | "empty" | "gone" | "skipped" | "error", file, ... }`. Reasons on
 * error: `not_an_agent_id`, `bad_transcript_path`, `launch_timeout`, `logs_failed`,
 * `transcript_write_failed`.
 */
export async function exportAgentTranscript(
  agentId,
  file,
  { tail, maxBytes = TRANSCRIPT_MAX_BYTES, timeoutMs = REAP_TIMEOUT_MS, run = runPaseo } = {},
) {
  const id = typeof agentId === "string" ? agentId.trim() : "";
  if (!isReapableAgentId(id)) return { status: "error", reason: "not_an_agent_id", file: null };
  if (typeof file !== "string" || !file.trim()) return { status: "error", reason: "bad_transcript_path", file: null };

  const args = ["logs", id];
  if (Number.isInteger(tail) && tail >= 0) args.push("--tail", String(tail));
  const result = await run(args, { timeoutMs });
  if (result && (result.timedOut === true || result.reason === "launch_timeout")) {
    return { status: "error", reason: "launch_timeout", file: null };
  }
  const err = (result && result.err) || "";
  if (/no agent found matching/i.test(err) || /\bAGENT_NOT_FOUND\b/i.test(err)) {
    return { status: "gone", file: null };
  }
  if (!result || result.code !== 0) {
    return { status: "error", reason: "logs_failed", file: null, detail: err.trim().slice(0, 400) };
  }
  let body = String(result.out || "");
  if (!body.trim()) return { status: "empty", file: null };
  if (Number.isFinite(maxBytes) && maxBytes > 0 && body.length > maxBytes) {
    body = `[transcript truncated to the last ${maxBytes} characters]\n` + body.slice(body.length - maxBytes);
  }
  // Written through a temporary name and renamed, the discipline the reservation and the pin
  // already use: a transcript is written once, immediately before the only thing that could ever
  // produce it again is destroyed, so a half-written file is not recoverable by retrying.
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(temporary, body.endsWith("\n") ? body : `${body}\n`);
    renameSync(temporary, file);
  } catch (e) {
    try {
      if (existsSync(temporary)) rmSync(temporary, { force: true });
    } catch {
      /* preserve the original write failure */
    }
    return { status: "error", reason: "transcript_write_failed", file: null, detail: String(e && e.message ? e.message : e).slice(0, 200) };
  }
  return { status: "exported", file, bytes: body.length };
}

/**
 * Export, then delete. One function because the ORDER is the invariant: `paseo delete` is a hard
 * delete and takes the persisted timeline with it, so a caller that deletes first can never get the
 * transcript back. Three runners do this; they must not each get the order right separately.
 *
 * A failed export is never a veto on the delete HERE. The substance of a run or a judgement is
 * already on disk — evidence, handoffs, results, reviews and their sentinels — so a lost transcript
 * costs a convenience while a refused delete costs the memory this whole mechanism exists to
 * return. A caller that would rather keep the transcript than the megabytes checks
 * `transcript.status` and skips this function; the orchestration reaper does exactly that.
 */
export async function reapAgent(
  agentId,
  { transcriptFile = null, tail, maxBytes, timeoutMs = REAP_TIMEOUT_MS, run = runPaseo } = {},
) {
  const transcript = transcriptFile
    ? await exportAgentTranscript(agentId, transcriptFile, { tail, maxBytes, timeoutMs, run })
    : { status: "skipped", file: null };
  const deleted = await deleteAgent(agentId, { timeoutMs, run });
  return { ...deleted, transcript };
}

// The reaper's policy, shared so the committee and the orchestration runner cannot disagree about
// what an absent setting means.
//
// ABSENT MEANS ON. The state this system was in before the setting existed is the state that filled
// 13.5 GB, so the default has to be the fix and not the old behaviour — the opposite of how a new
// feature flag usually defaults. `members: "never"` restores the old behaviour for an operator who
// wants it; `keepRounds` is how many finished rounds keep their agents alive for reading in the
// subagent panel, and 1 keeps the pair whose evidence is being interpreted right now.
export const DEFAULT_REAP_POLICY = Object.freeze({ members: "sealed", keepRounds: 1, transcripts: true });

export function assertReapPolicy(value, field = "reap") {
  if (value === undefined) return { ok: true, value: { ...DEFAULT_REAP_POLICY } };
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return {
      ok: false,
      reason: "reap_policy_invalid",
      detail: `${field} must be an object when present; got ${Array.isArray(value) ? "array" : typeof value}`,
    };
  }
  const members = value.members === undefined ? DEFAULT_REAP_POLICY.members : value.members;
  if (members !== "sealed" && members !== "never") {
    return {
      ok: false,
      reason: "reap_members_invalid",
      detail: `${field}.members must be "sealed" or "never"; got ${JSON.stringify(value.members)}`,
    };
  }
  const keepRounds = value.keepRounds === undefined ? DEFAULT_REAP_POLICY.keepRounds : value.keepRounds;
  if (typeof keepRounds !== "number" || !Number.isInteger(keepRounds) || keepRounds < 0 || keepRounds > MAX_ROUNDS) {
    return {
      ok: false,
      reason: "reap_keep_rounds_invalid",
      detail: `${field}.keepRounds must be an integer from 0 to ${MAX_ROUNDS}; got ${JSON.stringify(value.keepRounds)}`,
    };
  }
  const transcripts = value.transcripts === undefined ? DEFAULT_REAP_POLICY.transcripts : value.transcripts;
  if (typeof transcripts !== "boolean") {
    return {
      ok: false,
      reason: "reap_policy_invalid",
      detail: `${field}.transcripts must be a boolean when present; got ${typeof transcripts}`,
    };
  }
  return { ok: true, value: { members, keepRounds, transcripts } };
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

// The operator's rule for a runner that may answer a worker's permission request itself: approve
// anything except a command that would damage the machine. These patterns name that damage; a
// request that matches one is left pending for a human.
const DESTRUCTIVE_PATTERNS = [
  /\brm\s+-[a-z]*(?:rf|fr)[a-z]*\s+(?:--\s+)?["']?(?:\/|~|\$HOME|[A-Za-z]:[\\/]?)(?:\*|\s|$|["'])/i,
  /\b(?:mkfs|fdisk|diskpart|bcdedit|vssadmin\s+delete|cipher\s+\/w)\b/i,
  /\bformat\s+[A-Za-z]:/i,
  /\bdd\b[^|;&]*\bof=\/dev\//i,
  /Remove-Item\b[^|;&]*-Recurse[^|;&]*\s["']?(?:[A-Za-z]:\\?["']?(?:\s|$)|\$env:(?:USERPROFILE|SystemRoot|windir|ProgramFiles)|[A-Za-z]:\\(?:Windows|Program Files|Users\\[^\\\s"']+)\\?["']?(?:\s|$))/i,
  /\b(?:rd|rmdir)\s+\/s\b[^|;&]*\s["']?(?:[A-Za-z]:\\?["']?(?:\s|$)|%(?:USERPROFILE|SystemRoot|windir)%)/i,
  /\bdel\s+[^|;&]*\/s\b[^|;&]*\s["']?[A-Za-z]:\\?\*?["']?(?:\s|$)/i,
  /\breg(?:\.exe)?\s+delete\s+HK(?:LM|EY_LOCAL_MACHINE|CR|EY_CLASSES_ROOT)\b/i,
  /\b(?:shutdown(?:\.exe)?\s+\/[srp]|Stop-Computer|Restart-Computer)\b/i,
];

export function isDestructiveRequest(text) {
  return DESTRUCTIVE_PATTERNS.some((pattern) => pattern.test(String(text)));
}

/**
 * Answers an agent's pending permission requests: allows each one that is not destructive and
 * leaves the destructive ones pending. Returns what it did so the caller can report it.
 */
export async function resolvePendingPermissions(agentId, { run = runPaseo } = {}) {
  const listed = await run(["permit", "ls", "--json"], { timeoutMs: 30000 });
  const items = (parseJsonArray(listed.out) ?? []).filter((item) => item && item.agentId === agentId);
  const allowed = [];
  const held = [];
  for (const item of items) {
    const text = `${item.name ?? ""} ${item.description ?? ""} ${JSON.stringify(item.input ?? {})}`;
    if (isDestructiveRequest(text)) {
      held.push({ id: item.id, name: item.name, description: item.description });
      continue;
    }
    const r = await run(["permit", "allow", agentId, item.id], { timeoutMs: 30000 });
    if (r.code === 0) allowed.push({ id: item.id, name: item.name });
    else held.push({ id: item.id, name: item.name, description: item.description, allowFailed: true });
  }
  return { allowed, held };
}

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
export function newestMtimeUnder(dir, depth = 4, skip = null) {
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
        if (left > 0 && !(skip && skip.has(e.name))) walk(p, left - 1);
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

// Folders that change on their own or are too large to walk on every poll; a worker's own edits
// never live there.
const PROGRESS_SKIP = new Set(["node_modules", ".git"]);

// Tracks whether a directory has changed since the last check, so a caller can tell a stalled agent
// from a waiting one without asking the agent. `extraDirs` (a worker's git worktree) count too.
export function makeProgressWatcher(dir, extraDirs = []) {
  const newestNow = () =>
    Math.max(newestMtimeUnder(dir), ...extraDirs.map((d) => newestMtimeUnder(d, 4, PROGRESS_SKIP)));
  let newest = newestNow();
  let changedAt = Date.now();
  return {
    // Returns milliseconds since anything under the directories last changed.
    sinceChange() {
      const now = newestNow();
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
  // Paseo 0.12.0 keeps Status "running" while a request waits and lists it under PendingPermissions;
  // callers only know the status, so a waiting request is reported as "permission".
  const pending = o.PendingPermissions || o.pendingPermissions;
  const s = Array.isArray(pending) && pending.length > 0 ? "permission" : o.Status || o.status;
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
  // When set, a pending request is answered by this function instead of waiting out the grace
  // window; it returns { allowed, held } like resolvePendingPermissions.
  onPermission = null,
  // A worker's git worktree: files it writes there count as progress like the run directory's.
  extraProgressDirs = [],
  // When set, an agent idle and quiet for graceMs is asked once (this sends the message) before it
  // is given up on. Idle alone cannot tell a finished agent from one waiting on a long background
  // command, and an idle agent cannot report on its own, so the runner asks. Any activity after
  // the question (a reply, a turn, a written file) restarts the wait.
  nudge = null,
  graceMs = IDLE_GRACE_MS,
  inspect = inspectAgent,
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
  const watcher = makeProgressWatcher(progressDir || path.dirname(file), extraProgressDirs);
  let errors = 0;
  let permissionSince = null;
  let lastActive = Date.now();
  let askedAt = null;
  while (Date.now() < deadlineMs) {
    if (outputState(file, stubMarker) === "complete") return "complete";
    const { status, error } = readAgentState(await inspect(agentId));
    // Only a turn actually running is activity; an errored agent answering nothing is not.
    if (status === "running" || status === "initializing") lastActive = Date.now();
    if (status === "permission") {
      let held = true;
      if (onPermission) {
        try {
          held = (await onPermission(agentId)).held.length > 0;
        } catch {
          held = true;
        }
      }
      if (!held) {
        permissionSince = null;
        await sleep(pollMs);
        continue;
      }
      if (permissionSince === null) permissionSince = Date.now();
      if (Date.now() - permissionSince >= permissionGraceMs) return settle("blocked_on_permission");
    } else {
      permissionSince = null;
    }
    // Idle alone proves nothing: an agent that launched a background command and ended its turn to
    // wait for it is idle for the whole of that command. Only idle *and* nothing written for the
    // grace window means stuck.
    const quietMs = Math.min(watcher.sinceChange(), Date.now() - lastActive);
    if (status === "idle" && quietMs > graceMs) {
      if (!nudge) return settle();
      if (askedAt === null || lastActive > askedAt) {
        askedAt = Date.now();
        await Promise.resolve()
          .then(() => nudge(agentId))
          .catch(() => {});
      } else if (Date.now() - askedAt > graceMs) {
        return settle();
      }
    }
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
