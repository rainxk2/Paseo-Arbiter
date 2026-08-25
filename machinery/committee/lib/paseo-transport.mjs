// Shared Paseo transport for the committee, orchestration, and loop runners.
//
// Everything in this file was paid for in a live failure. Nothing here is a preference. It lives in
// one place because it was previously copied, and the copy immediately drifted: the argument guard
// that judgement 002 ordered was added to the committee runner and silently missing from the
// orchestration one.
//
// Imported by absolute path from `~/.committee/lib/`, so a skill installed into several provider
// homes still shares exactly one copy.

import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export const committeeHome = () => process.env.COMMITTEE_HOME || path.join(homedir(), ".committee");

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- tool policy

// A worker's working directory is not the repository, so every read of the material it was asked to
// examine raises a permission request. Nothing approves those on its own and the worker sits
// blocked until its round times out — eleven minutes, in the run where this was found.
//
// Shell tools are on this list deliberately. Analysis-only forbids *editing*, not *executing*: a
// worker measuring a claim with a command is gathering evidence, which is its job.
export const READ_TOOLS = [
  "Read", "Glob", "Grep", "Search", "List", "LS", "NotebookRead", "WebFetch", "WebSearch",
  "Bash", "BashOutput", "KillShell", "Shell", "Execute", "Terminal", "PowerShell",
];

// Only a worker that must write code gets these. A worker reaching for one without them is
// reported rather than approved, which is how an analysis-only role trying to edit becomes visible.
export const EDIT_TOOLS = ["Write", "Edit", "MultiEdit", "NotebookEdit", "Apply", "ApplyPatch"];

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

// ---------------------------------------------------------------- argument safety

// On Windows the CLI is a .cmd, which Node can only launch through a shell — and `shell: true`
// concatenates arguments with no escaping at all. An unquoted multi-word argument is split by
// cmd.exe, which once delivered a bare judgement id as an entire member prompt.
export function winQuote(value) {
  const s = String(value);
  return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`;
}

// Judgement 002, converged verdict: guard the whole argument vector, not the prompt alone. Moving
// one argument into a file would still leave --model, --mode, --cwd and --title crossing cmd.exe.
// Reject rather than extend the quoting: winQuote implements the argv rule correctly and cannot be
// made to cover shell metacharacters.
//
// Newlines are rejected everywhere — a single-line prompt is a protocol invariant, not only a
// Windows constraint. Percent expansion and the length ceiling are cmd.exe behaviours and are
// checked on Windows only, where a POSIX path containing `%` is legitimate and ARG_MAX is millions.
export const MAX_COMMAND_LINE = 2000; // 4x margin against cmd.exe's 8191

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
    const child = spawn(isWin ? winQuote(cli) : cli, isWin ? args.map(winQuote) : args, {
      shell: isWin,
      detached: !isWin,
      windowsHide: true,
      env: process.env,
    });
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

// ---------------------------------------------------------------- permissions

export const PERMIT_POLL_MS = 2500;

// Runs alongside a dispatch. Workers are identified by their labels rather than by agent id,
// because a blocking `paseo run` only reports its agent id once the worker has already finished —
// far too late to unblock it.
//
// `labels` is an array of `key=value` strings that together select this dispatch's workers and
// nothing else. Nested runners must not share a label set, or an outer approver will answer for an
// inner one's workers.
//
// **It approves everything its own workers ask for, and records what it approved.**
//
// It used to hold an allow-list and refuse anything outside it. That list bought no safety and cost
// whole runs. It bought nothing because it already contained the shell tools, so a worker that
// wanted to do damage never needed a tool the list withheld — and because a worker running in a
// permissive Paseo mode is never asked in the first place, so the list only ever saw the requests
// that happened to surface. It cost runs because one unlisted tool name deadlocks a worker until
// its round times out, and there is no bounded list of tool names to get right: the list was
// extended for shell tools after an eleven-minute stall, then for edit tools after a reviewer
// blocked forever trying to write its own `.done` sentinel, and a chain still stalled on tools that
// were never enumerated at all.
//
// What actually constrains a worker is structural: its working directory, the reviews, the diff,
// and the repository cleanliness check. Those hold whether or not a request was refused here.
// A refusal only ever chose a hang over a record. This keeps the record.
export function startPermissionApprover({ labels, control, notable = new Set([...READ_TOOLS, ...EDIT_TOOLS]) }) {
  const approved = new Map(); // agentId -> Set of tool names
  const surprises = new Map(); // agentId -> Set of tool names outside `notable`
  const labelArgs = labels.flatMap((l) => ["--label", l]);
  const loop = (async () => {
    while (!control.stop) {
      await sleep(PERMIT_POLL_MS);
      if (control.stop) break;
      const pend = parseJsonArray((await runPaseo(["permit", "ls", "--json"], { timeoutMs: 30000 })).out);
      if (!pend || pend.length === 0) continue;

      const mine = parseJsonArray((await runPaseo(["ls", ...labelArgs, "--json"], { timeoutMs: 30000 })).out);
      if (!mine) continue;
      const ours = new Set(mine.map((a) => a.id || a.Id || a.agentId).filter(Boolean));

      const byAgent = new Map();
      for (const req of pend) {
        if (!req || !ours.has(req.agentId)) continue;
        if (!byAgent.has(req.agentId)) byAgent.set(req.agentId, new Set());
        byAgent.get(req.agentId).add(req.name);
      }
      for (const [agentId, tools] of byAgent) {
        if (!approved.has(agentId)) approved.set(agentId, new Set());
        for (const t of tools) {
          approved.get(agentId).add(t);
          if (!notable.has(t)) {
            if (!surprises.has(agentId)) surprises.set(agentId, new Set());
            surprises.get(agentId).add(t);
          }
        }
        await runPaseo(["permit", "allow", agentId, "--all", "--json"], { timeoutMs: 30000 });
      }
    }
  })();
  return { approved, surprises, done: loop };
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
// A sighting can be transient while an approver answers it; a request that persists through the grace
// window is terminal because no approver has cleared it in a reasonable amount of time.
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
