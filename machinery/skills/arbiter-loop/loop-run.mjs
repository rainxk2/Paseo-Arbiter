#!/usr/bin/env node
// The loop driver: committee → orchestration → committee, until something ships or a brake fires.
//
//   node loop-run.mjs --problem <file> --repo <path> [--project <name>]
//                     [--max-judgements 3] [--judgement-timeout 60m] [--run-timeout 90m]
//                     [--from-judgement <absolute-dir>]
//
// It spawns two kinds of agent and reads files between them:
//
//   an ARBITER, which follows the committee skill and produces one terminal file
//   an ORCHESTRATOR, which follows the orchestration skill and produces one outcome file
//
// It makes no judgements of its own. Every decision belongs to one of those two agents; this file
// only decides when to stop, and it does that from files on disk rather than from anything an
// agent reports about itself.

import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import {
  existsSync,
  openSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  readdirSync,
  appendFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const LIB = path.join(process.env.COMMITTEE_HOME || path.join(homedir(), ".committee"), "lib", "paseo-transport.mjs");
const T = await import(pathToFileURL(LIB).href);
const {
  resolvePaseo, runPaseo, assertShellSafe, assertPromptSane, isPathShellSafe,
  lastJsonObject, readAgentState, inspectAgent, sleep, parseDuration, parseJsonArray,
  makeProgressWatcher, IDLE_GRACE_MS, PERMISSION_GRACE_MS, findAgentByLabels, staggerSameProvider,
  assertFastMode,
} = T;

async function launchFastAgent(options, dependencies) {
  try {
    const fast = await import(pathToFileURL(path.join(path.dirname(LIB), "paseo-fast-launch.mjs")).href);
    return await fast.launchFastAgent(options, dependencies);
  } catch (error) {
    if (error && typeof error === "object" && !error.reason) error.reason = "fast_bridge_unavailable";
    throw error;
  }
}

const DEFAULT_MAX_JUDGEMENTS = 3;
const DEFAULT_JUDGEMENT_TIMEOUT = "60m";
const DEFAULT_RUN_TIMEOUT = "90m";

// ---------------------------------------------------------------- config

function loopConfig() {
  const p = path.join(process.env.COMMITTEE_HOME || path.join(homedir(), ".committee"), "loop.json");
  const fallback = {
    arbiter: { provider: "claude", model: "claude-opus-5", thinking: "high", mode: "bypassPermissions", fast: false },
    orchestrator: { provider: "claude", model: "claude-opus-5", thinking: "high", mode: "bypassPermissions", fast: false },
  };
  if (!existsSync(p)) return fallback;
  try {
    const c = JSON.parse(readFileSync(p, "utf8"));
    return { arbiter: { ...fallback.arbiter, ...(c.arbiter || {}) }, orchestrator: { ...fallback.orchestrator, ...(c.orchestrator || {}) } };
  } catch {
    return fallback;
  }
}

function loopConfigFastError(cfg) {
  for (const role of ["arbiter", "orchestrator"]) {
    const fast = assertFastMode(cfg?.[role]?.fast, `${role}.fast`);
    if (!fast.ok) {
      return {
        reason: "loop_config_fast_invalid",
        message: `${role}.fast is invalid: ${fast.reason}: ${fast.detail}`,
      };
    }
  }
  return null;
}

// The chain has no permission approver, so a mode that can prompt would leave a stage waiting
// until its deadline with no one able to answer it. These are the provider/mode pairs known to
// complete without an interactive permission request; an unknown pair fails closed.
const NONINTERACTIVE_MODES = new Map([
  ["claude", new Set(["bypassPermissions"])],
  ["codex", new Set(["full-access"])],
]);

function loopConfigModeError(cfg) {
  for (const role of ["arbiter", "orchestrator"]) {
    const roleCfg = cfg && cfg[role];
    const provider = roleCfg && typeof roleCfg.provider === "string" ? roleCfg.provider.trim() : "";
    const mode = roleCfg && typeof roleCfg.mode === "string" ? roleCfg.mode.trim() : "";
    const knownModes = NONINTERACTIVE_MODES.get(provider);
    if (!provider || !mode || !knownModes || !knownModes.has(mode)) {
      const accepted = knownModes ? [...knownModes].join(", ") : "a provider-specific noninteractive mode";
      return {
        reason: "loop_config_noninteractive_mode_invalid",
        message: `${role} requires a known noninteractive mode for provider ${provider || "<missing>"}; got ${mode || "<missing>"} (expected one of: ${accepted}).`,
      };
    }
  }
  return null;
}

// Overridable for the same reason COMMITTEE_HOME is, and for one more: `test-reopen.mjs` drives the
// real `runChain`, so without a redirect every test run wrote stub judgements into the user's own
// judgement directory under a project named ReopenTest. Those stubs then showed up alongside real
// work in the plugin's chain listing, and a real project of that name would have collided with them.
function documentsRoot() {
  if (process.env.COMMITTEE_DOCS) return process.env.COMMITTEE_DOCS;
  const docs = path.join(homedir(), "Documents");
  return existsSync(docs) ? docs : path.join(homedir(), ".local", "share");
}

// Max plus one, never reused. Creating the directory is the lock: a collision retries with the
// next number, exactly as the committee does.
function nextNumberedDir(parent, prefix) {
  mkdirSync(parent, { recursive: true });
  const used = readdirSync(parent)
    .map((n) => new RegExp(`^${prefix}-(\\d{3})$`).exec(n))
    .filter(Boolean)
    .map((m) => Number(m[1]));
  let n = (used.length ? Math.max(...used) : 0) + 1;
  for (;;) {
    const dir = path.join(parent, `${prefix}-${String(n).padStart(3, "0")}`);
    try {
      mkdirSync(dir);
      return { dir, n };
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      n += 1;
    }
  }
}

// ---------------------------------------------------------------- driver agents

// How often the driver may re-ask paseo for a stage's nested agents while that stage sits idle
// with a quiet directory, and how much longer than the idle grace it then waits once the answer
// is "nothing is running". The extra margin exists because a role that dies without writing its
// output is discovered by its own runner only after the same idle grace; a driver failing the
// stage on that identical clock would race the runner's recovery and re-create the misread this
// probe removes.
const INNER_PROBE_MIN_INTERVAL_MS = 60 * 1000;
const INNER_DEAD_EXTRA_MS = 5 * 60 * 1000;

/**
 * Answers whether any member or role of a stage is still working, by the labels the nested
 * runners put on their agents (`repo`/`judgement` for seats, `project`/`run` for roles). The
 * driver's own stage agents carry `chain`/`stage` and never those pairs, so the probe cannot
 * match the stage it is watching. `true` means something nested is live, `false` means the
 * listing was readable and nothing matching is running, and `null` means the question could not
 * be answered — callers must treat `null` as live, because a probe outage that fails a healthy
 * chain is exactly the misread this probe exists to prevent.
 */
export async function anyInnerAgentAlive(labels, { run = runPaseo } = {}) {
  if (!Array.isArray(labels) || labels.length === 0) return null;
  const labelArgs = labels.flatMap((label) => ["--label", label]);
  const res = await run(["ls", "-g", ...labelArgs, "--json"], { timeoutMs: 30000 });
  if (!res || res.timedOut === true || res.reason === "launch_timeout" || res.code !== 0) return null;
  const rows = parseJsonArray(res.out || "");
  if (!rows) return null;
  return rows.some((row) => {
    const status = String(row && row.status ? row.status : "").toLowerCase();
    return status === "running" || status === "initializing" || status === "permission";
  });
}

/**
 * Build the CLI argument vector for one stage launch.
 *
 * Separated from runDriver so the length test can measure the vector this driver actually sends
 * rather than a replica of it. The replica was not hypothetical: a `--tag` flag added here left all
 * 329 runner checks green while the real arbiter launch measured 2004 against a 2000-character
 * budget, because the test was measuring its own copy of a comment that said "mirrors runDriver flag
 * for flag" and nothing enforced it.
 */
function driverLaunchArgs({ cwd, labels, title, prompt, cfg }) {
  const args = ["run", "--provider", cfg.provider];
  if (cfg.model) args.push("--model", cfg.model);
  if (cfg.thinking) args.push("--thinking", cfg.thinking);
  if (cfg.mode) args.push("--mode", cfg.mode);
  args.push("-d", "--cwd", cwd, "--title", title);
  for (const l of labels) args.push("--label", l);
  args.push("--json", prompt);
  return args;
}

async function runDriver({ kind, prompt, cwd, labels, title, timeout, cfg, isDone, innerLabels }) {
  const args = driverLaunchArgs({ cwd, labels, title, prompt, cfg });

  const sane = assertPromptSane(prompt, [cwd]);
  if (!sane.ok) return { ok: false, reason: sane.reason };
  if (cfg.fast === true && (!cfg.provider || !cfg.model)) {
    return {
      ok: false,
      reason: "fast_mode_capability_unanswerable",
      detail: "Fast mode requires an exact provider and model",
    };
  }
  if (cfg.fast !== true) {
    const safe = assertShellSafe(resolvePaseo(), args);
    if (!safe.ok) return { ok: false, reason: safe.reason, detail: safe.detail };
  }

  // Same provider, same CLI home, same state database: two of them booting together corrupts it.
  // The stage deadline starts after this courtesy wait, so the configured working time is not
  // silently consumed by a stagger intended only to protect the provider's state database.
  await staggerSameProvider(cfg.provider);
  const deadlineMs = Date.now() + parseDuration(timeout);
  let res;
  let fastError = null;
  if (cfg.fast === true) {
    try {
      const launched = await launchFastAgent(
        {
          fast: true,
          provider: cfg.provider,
          model: cfg.model,
          cwd,
          initialPrompt: prompt,
          title,
          labels,
          ...(cfg.thinking ? { thinking: cfg.thinking } : {}),
          ...(cfg.mode ? { mode: cfg.mode } : {}),
        },
        { timeoutMs: 60000 },
      );
      res = { code: 0, out: JSON.stringify(launched), err: "" };
    } catch (error) {
      fastError = error;
      const timedOut = error?.reason === "fast_bridge_timeout";
      res = {
        code: timedOut ? null : 1,
        out: "",
        err: String(error?.message || error),
        reason: error?.reason || "fast_bridge_failed",
        ...(timedOut ? { timedOut: true } : {}),
      };
    }
  } else {
    res = await runPaseo(args, { timeoutMs: 60000 });
  }
  const parsed = lastJsonObject(res.out);
  let agentId = parsed && typeof parsed.agentId === "string" ? parsed.agentId : null;
  const launchTimedOut = res.timedOut === true || res.reason === "launch_timeout" || fastError?.reason === "fast_bridge_timeout";
  let recovery = null;
  if (launchTimedOut && !agentId) {
    try {
      recovery = await findAgentByLabels(labels);
    } catch (e) {
      recovery = { status: "error", reason: "label_recovery_failed", detail: String(e && e.message ? e.message : e) };
    }
    if (recovery.status === "found") {
      const candidate = recovery.agent;
      const recoveredId = typeof candidate === "string"
        ? candidate
        : candidate && (candidate.agentId || candidate.id || candidate.Id);
      if (typeof recoveredId === "string" && recoveredId) agentId = recoveredId;
    }
  }
  if (launchTimedOut && !agentId) {
    const detail = recovery
      ? `${recovery.status}${recovery.reason ? `:${recovery.reason}` : ""}`
      : "not_attempted";
    return { ok: false, reason: fastError?.reason || "launch_timeout", detail: fastError?.message || detail, agentId: null };
  }
  if (fastError && !agentId) {
    return { ok: false, reason: fastError.reason || "fast_bridge_failed", detail: fastError.message || String(fastError) };
  }
  if (!agentId && res.code !== 0) {
    return { ok: false, reason: "spawn_failed", detail: (res.err || res.out).trim().slice(0, 400) };
  }
  if (!agentId) {
    return { ok: false, reason: "agent_id_missing" };
  }
  // A stage is finished when its terminal file and ready marker exist — not when a launcher says so,
  // the agent goes idle.
  //
  // **Idle does not mean finished.** An arbiter starts a committee round as a background command
  // and ends its turn to wait for the notification; it is idle, correctly, for the whole of that
  // round. Reading idle as "stopped without producing anything" failed a live chain seventy-five
  // seconds in, while the judgement it had given up on went on to complete a full verdict.
  //
  // So idle only counts alongside a stage directory that has stopped changing. Progress is a file
  // appearing, which is the same signal everything else here trusts.
  const watcher = makeProgressWatcher(cwd);
  let errors = 0;
  let permissionSince = null;
  // Last moment the stage showed evidence of life: a directory change, a non-idle status, or a
  // nested agent still working. Only the idle-and-quiet state stops refreshing it.
  let lastLifeMs = Date.now();
  let lastInnerProbeMs = 0;
  while (Date.now() < deadlineMs) {
    if (isDone()) return { ok: true, agentId };
    const { status, error } = readAgentState(await inspectAgent(agentId));
    if (status === "permission" || status === "blocked_on_permission") {
      if (isDone()) return { ok: true, agentId };
      if (status === "blocked_on_permission") {
        return { ok: false, reason: "blocked_on_permission", agentId };
      }
      if (permissionSince === null) permissionSince = Date.now();
      if (Date.now() - permissionSince >= (PERMISSION_GRACE_MS ?? 15000)) {
        return { ok: false, reason: "blocked_on_permission", agentId };
      }
    } else {
      permissionSince = null;
    }
    if (status === "idle" && watcher.sinceChange() > IDLE_GRACE_MS) {
      // Idle past the quiet grace is still not death while nested work is live: run-003's
      // orchestrator was idle, correctly, for the whole of a finder that worked in a worktree
      // and touched nothing in the run directory, and the driver failed a run that went on to
      // ship. Ask for the stage's own members or roles before giving up.
      if (!innerLabels) {
        await sleep(3000);
        return isDone() ? { ok: true, agentId } : { ok: false, reason: "idle_without_terminal_file", agentId };
      }
      if (Date.now() - lastInnerProbeMs >= INNER_PROBE_MIN_INTERVAL_MS) {
        lastInnerProbeMs = Date.now();
        if ((await anyInnerAgentAlive(innerLabels)) !== false) lastLifeMs = Date.now();
      }
      if (Date.now() - lastLifeMs > IDLE_GRACE_MS + INNER_DEAD_EXTRA_MS) {
        await sleep(3000);
        return isDone() ? { ok: true, agentId } : { ok: false, reason: "idle_without_terminal_file", agentId };
      }
    } else {
      lastLifeMs = Date.now();
    }
    if (error) {
      // `paseo inspect` answers for a missing agent with a valid `{"error":...}` object, so a check
      // that only looks for Status sees nothing and waits out a deadline measured in hours for an
      // agent that no longer exists. One failure can be transient; two in a row is unreachable.
      if (++errors >= 2) {
        await sleep(3000);
        return isDone() ? { ok: true, agentId } : { ok: false, reason: `agent_unreachable:${error}`, agentId };
      }
    } else {
      errors = 0;
    }
    await sleep(5000);
  }
  return { ok: false, reason: "timeout", agentId };
}

// ---------------------------------------------------------------- committee stage

const jidOf = (n) => `j${String(n).padStart(3, "0")}`;
const TERMINAL_FILE_RE = /^j(\d{3})-(verdict|verdict-handoff|error)\.md$/;

function readyMarkerPath(dir, n) {
  return path.join(dir, `${jidOf(n)}-ready.json`);
}

function sha256File(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function terminalFiles(dir) {
  if (!existsSync(dir)) return [];
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .map((file) => {
      const match = TERMINAL_FILE_RE.exec(file);
      if (!match) return null;
      const kind = match[2] === "verdict-handoff" ? "handoff" : match[2];
      return { file, path: path.join(dir, file), kind, n: Number(match[1]) };
    })
    .filter(Boolean);
}

function markerField(marker, names) {
  for (const name of names) {
    if (Object.prototype.hasOwnProperty.call(marker, name)) return marker[name];
  }
  return undefined;
}

function normalizeReadyMarker(marker) {
  if (!marker || typeof marker !== "object" || Array.isArray(marker)) return null;
  return {
    judgementNumber: markerField(marker, ["judgementNumber", "judgement", "number"]),
    terminalFilename: markerField(marker, ["terminalFilename", "terminal", "terminalFile"]),
    terminalSha256: markerField(marker, ["terminalSha256", "sha256", "hash"]),
    intentNonce: markerField(marker, ["intentNonce", "nonce"]),
  };
}

function markerNumberMatches(value, n) {
  return value === n || value === String(n) || value === String(n).padStart(3, "0") || value === jidOf(n);
}

function readReadyMarker(dir, n, terminal) {
  const markerPath = readyMarkerPath(dir, n);
  if (!existsSync(markerPath)) {
    return { ok: false, reason: "adopted_judgement_marker_missing", path: markerPath };
  }

  let marker;
  try {
    marker = normalizeReadyMarker(JSON.parse(readFileSync(markerPath, "utf8")));
  } catch {
    return { ok: false, reason: "adopted_judgement_marker_invalid", path: markerPath };
  }
  if (!marker || !markerNumberMatches(marker.judgementNumber, n)) {
    return { ok: false, reason: "adopted_judgement_number_mismatch", path: markerPath };
  }
  if (terminal && marker.terminalFilename !== terminal.file) {
    return { ok: false, reason: "adopted_judgement_marker_terminal_mismatch", path: markerPath };
  }
  if (typeof marker.terminalSha256 !== "string" || !/^[a-f0-9]{64}$/i.test(marker.terminalSha256)) {
    return { ok: false, reason: "adopted_judgement_marker_invalid", path: markerPath };
  }
  if (!terminal) {
    return { ok: false, reason: "adopted_judgement_terminal_missing", path: markerPath };
  }
  let actualHash;
  try {
    actualHash = sha256File(terminal.path);
  } catch {
    return { ok: false, reason: "adopted_judgement_terminal_unreadable", path: terminal.path };
  }
  if (marker.terminalSha256.toLowerCase() !== actualHash) {
    return { ok: false, reason: "adopted_judgement_hash_mismatch", path: terminal.path };
  }
  if (typeof marker.intentNonce !== "string" || !marker.intentNonce.trim()) {
    return { ok: false, reason: "adopted_judgement_marker_invalid", path: markerPath };
  }
  return { ok: true, path: markerPath, marker };
}

function committeeReady(dir, n) {
  const terminal = committeeTerminal(dir, n);
  if (!terminal) return { ok: false, reason: "adopted_judgement_terminal_missing" };
  return readReadyMarker(dir, n, terminal);
}

// A failed stage can leave its terminal just before it writes the ready marker. Give that close
// protocol a short recovery window, never another full stage deadline.
const RECOVERY_READY_GRACE_MS = 30 * 1000;
const RECOVERY_READY_POLL_MS = 1000;

async function waitForCommitteeReady(dir, n) {
  const deadline = Date.now() + RECOVERY_READY_GRACE_MS;
  let ready = committeeReady(dir, n);
  while (!ready.ok && Date.now() < deadline) {
    await sleep(Math.min(RECOVERY_READY_POLL_MS, deadline - Date.now()));
    ready = committeeReady(dir, n);
  }
  return ready;
}

function committeeTerminal(dir, n) {
  const jid = jidOf(n);
  for (const [file, kind] of [
    [`${jid}-verdict.md`, "verdict"],
    [`${jid}-verdict-handoff.md`, "handoff"],
    [`${jid}-error.md`, "error"],
  ]) {
    const p = path.join(dir, file);
    if (existsSync(p)) return { kind, file, path: p, text: readFileSync(p, "utf8") };
  }
  return null;
}

function cleanIntentValue(value) {
  return String(value)
    .trim()
    .replace(/^([`"'])(.*)\1$/, "$2")
    .replace(/^\*\*(.*)\*\*$/, "$1")
    .trim();
}

// Canonical adoption-intent.md fields are one per line: `Project:`, `Judgement:`, `Nonce:`, etc.
function intentField(text, names) {
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  for (const line of String(text).split(/\r?\n/)) {
    const match = /^\s*(?:[-*]\s*)?(?:\*\*([a-z][a-z _-]*)[:=]\*\*|(?:\*\*)?([a-z][a-z _-]*)(?:\*\*)?\s*[:=])\s*(.*?)\s*$/i.exec(line);
    const key = match && (match[1] || match[2]);
    if (!key || !wanted.has(key.trim().toLowerCase())) continue;
    return cleanIntentValue(match[3]);
  }
  return null;
}

function adoptionFailure(reason, message) {
  return { ok: false, reason, message };
}

function validateAdoption(fromJudgement, explicitProject) {
  if (typeof fromJudgement !== "string" || !path.isAbsolute(fromJudgement)) {
    return adoptionFailure(
      "adopted_judgement_not_absolute",
      `--from-judgement must be an absolute judgement directory: ${fromJudgement || "<missing>"}`,
    );
  }

  const dir = path.resolve(fromJudgement);
  if (!existsSync(dir)) return adoptionFailure("adopted_judgement_missing", dir);
  try {
    if (!statSync(dir).isDirectory()) return adoptionFailure("adopted_judgement_not_directory", dir);
  } catch {
    return adoptionFailure("adopted_judgement_unreadable", dir);
  }

  const nameMatch = /^judgement-(\d{3})$/.exec(path.basename(dir));
  if (!nameMatch) {
    return adoptionFailure("adopted_judgement_name_invalid", `${dir} must be named judgement-NNN`);
  }
  const n = Number(nameMatch[1]);
  const judgeRoot = path.dirname(dir);
  const project = path.basename(judgeRoot);
  if (explicitProject && explicitProject !== project) {
    return adoptionFailure(
      "adoption_project_mismatch",
      `--project ${explicitProject} conflicts with adopted project ${project}`,
    );
  }

  let siblings;
  try {
    siblings = readdirSync(judgeRoot);
  } catch {
    return adoptionFailure("adopted_judgement_parent_unreadable", judgeRoot);
  }
  const judgementNumbers = siblings
    .filter((name) => /^judgement-\d{3}$/.test(name))
    .filter((name) => {
      try {
        return statSync(path.join(judgeRoot, name)).isDirectory();
      } catch {
        return false;
      }
    })
    .map((name) => Number(name.slice("judgement-".length)));
  if (judgementNumbers.length === 0 || Math.max(...judgementNumbers) !== n) {
    return adoptionFailure(
      "adopted_judgement_not_highest",
      `${dir} is not the highest-numbered judgement directory in ${judgeRoot}`,
    );
  }

  const terminals = terminalFiles(dir);
  if (terminals.length === 0) {
    return adoptionFailure("adopted_judgement_terminal_missing", `No terminal file exists in ${dir}`);
  }
  if (terminals.length > 1) {
    return adoptionFailure(
      "adopted_judgement_multiple_terminals",
      `Multiple terminal files exist in ${dir}: ${terminals.map((terminal) => terminal.file).join(", ")}`,
    );
  }
  const terminal = terminals[0];
  if (terminal.n !== n) {
    return adoptionFailure(
      "adopted_judgement_number_mismatch",
      `${terminal.file} does not match ${path.basename(dir)}`,
    );
  }
  try {
    if (!readFileSync(terminal.path, "utf8").trim()) {
      return adoptionFailure("adopted_judgement_terminal_empty", terminal.path);
    }
  } catch {
    return adoptionFailure("adopted_judgement_terminal_unreadable", terminal.path);
  }

  const ready = readReadyMarker(dir, n, terminal);
  if (!ready.ok) {
    return adoptionFailure(ready.reason, `${ready.reason}: ${ready.path || dir}`);
  }

  const intentPath = path.join(dir, "adoption-intent.md");
  if (!existsSync(intentPath)) return adoptionFailure("adoption_intent_missing", intentPath);
  let intentText;
  try {
    intentText = readFileSync(intentPath, "utf8");
  } catch {
    return adoptionFailure("adoption_intent_unreadable", intentPath);
  }
  if (!intentText.trim()) return adoptionFailure("adoption_intent_missing", intentPath);

  const intentProject = intentField(intentText, ["project"]);
  if (intentProject !== project) {
    return adoptionFailure(
      "adoption_intent_mismatch",
      `adoption-intent.md records project ${intentProject || "<missing>"}; expected ${project}`,
    );
  }
  const intentNonce = intentField(intentText, ["nonce", "intent nonce", "intent-nonce", "intent_nonce"]);
  if (!intentNonce) {
    return adoptionFailure(
      "adoption_intent_nonce_unreadable",
      `adoption-intent.md does not contain a readable nonce in ${dir}`,
    );
  }
  if (ready.marker.intentNonce.trim() !== intentNonce) {
    return adoptionFailure(
      "adoption_intent_mismatch",
      `ready marker nonce does not match adoption-intent.md in ${dir}`,
    );
  }

  return {
    ok: true,
    dir,
    n,
    project,
    judgeRoot,
    terminal,
    marker: ready.marker,
    intentPath,
    intentNonce,
  };
}

function resolvedPath(p) {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function pathInside(root, target) {
  const relative = path.relative(resolvedPath(root), resolvedPath(target));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function repoInsidePaseoWorktrees(repo) {
  return pathInside(path.join(homedir(), ".paseo", "worktrees"), repo);
}

function normalizeReference(value) {
  return String(value).replace(/\\/g, "/").toLowerCase();
}

function runTextFiles(dir, depth = 0) {
  if (depth > 4 || !existsSync(dir)) return [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = [];
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...runTextFiles(file, depth + 1));
      continue;
    }
    if (/\.(?:md|json|txt|log|yaml|yml)$/i.test(entry.name)) files.push(file);
  }
  return files;
}

function existingRunReferencesJudgement(runRoot, adoption) {
  if (!existsSync(runRoot)) return null;
  let names;
  try {
    names = readdirSync(runRoot);
  } catch {
    return null;
  }

  const project = adoption.project;
  const judgementName = path.basename(adoption.dir);
  const terminalName = adoption.terminal.file;
  const baseNeedles = [
    adoption.dir,
    adoption.terminal.path,
    terminalName,
    path.join(judgementName, terminalName),
    path.join(project, judgementName, terminalName),
    path.join("Committee", project, judgementName, terminalName),
  ];

  for (const name of names.filter((candidate) => /^run-\d{3}$/.test(candidate))) {
    const runDir = path.join(runRoot, name);
    try {
      if (!statSync(runDir).isDirectory()) continue;
    } catch {
      continue;
    }
    const needles = [
      ...baseNeedles,
      path.relative(runDir, adoption.dir),
      path.relative(runDir, adoption.terminal.path),
    ].map(normalizeReference);
    for (const file of runTextFiles(runDir)) {
      let text;
      try {
        if (path.basename(file) === "source-verdict.md" && sha256File(file) === adoption.marker.terminalSha256.toLowerCase()) {
          return { dir: runDir, file };
        }
        text = readFileSync(file, "utf8");
      } catch {
        continue;
      }
      const normalized = normalizeReference(text);
      if (needles.some((needle) => normalized.includes(needle))) return { dir: runDir, file };
    }
  }
  return null;
}

function adoptionRunRoot(adoption) {
  const committeeRoot = path.dirname(adoption.judgeRoot);
  const docsRoot = path.basename(committeeRoot).toLowerCase() === "committee"
    ? path.dirname(committeeRoot)
    : documentsRoot();
  return path.join(docsRoot, "Orchestration", adoption.project);
}

function arbiterPrompt({ dir, n, problemFile, repo, seed }) {
  const marker = readyMarkerPath(dir, n);
  const parts = [
    "Use the committee skill and follow it exactly. You are the Arbiter.",
    `Judgement directory: ${dir}. Judgement number: ${n}.`,
    `The problem to judge is in the file ${problemFile} — read it first.`,
    `The repository under judgement is ${repo}; cite evidence in it by absolute path.`,
    "Write D1 yourself, run the rounds with the spawn script, and finish with exactly one terminal file.",
    `Only after the terminal file and its seat disclosure are finalized, write ${marker} atomically by writing a temporary file in ${dir} and renaming it. Its JSON fields must be exactly judgementNumber (number ${n}), terminalFilename (the exact terminal filename), terminalSha256 (the SHA-256 of the finalized terminal bytes), and intentNonce (the nonce from adoption-intent.md when present, otherwise a fresh non-empty nonce). Do not write the ready marker before disclosure succeeds.`,
  ];
  if (seed) {
    parts.push(
      `This judgement was opened by an orchestration escalation recorded in ${seed}. Read it as`,
      "evidence of what was tried and what stopped it. Write your own D1 from it — do not copy it.",
    );
  }
  parts.push("Do not ask the user anything: nobody is watching. Where the committee guide allows a question, write the assumption instead.");
  return parts.join(" ");
}

// ---------------------------------------------------------------- orchestration stage

const OUTCOME_STATUSES = ["shipped", "escalated", "failed-procedural", "stopped"];

// Tolerant on purpose. A live run merged its work and wrote `## Status: \`shipped\``, and a strict
// `^status:` match read that as "unknown" and ended the chain as stopped — reporting a failure for
// a run that had succeeded. The status is a fact about the run, not about how the orchestrator
// chose to format its heading, so the parser accepts markdown decoration and backticks, and falls
// back to finding a known status word near the top of the file.
function orchestrationOutcome(dir) {
  const p = path.join(dir, "outcome.md");
  if (!existsSync(p)) return null;
  const text = readFileSync(p, "utf8");

  const decorated = /^\s*(?:#{1,6}\s*)?(?:\*\*)?status(?:\*\*)?\s*[:：]\s*(?:\*\*|`)?([a-z-]+)/im.exec(text);
  if (decorated && OUTCOME_STATUSES.includes(decorated[1])) {
    return { status: decorated[1], path: p, text };
  }
  const head = text.slice(0, 1200).toLowerCase();
  const found = OUTCOME_STATUSES.filter((s) => new RegExp(`\\b${s}\\b`).test(head));
  if (found.length === 1) return { status: found[0], path: p, text };

  return { status: "unknown", path: p, text };
}

function parseLeftovers(outcome) {
  const text = typeof outcome === "string" ? outcome : outcome && outcome.text;
  if (typeof text !== "string") return { ok: false, reason: "leftovers_block_missing" };
  const heading = /(?:^|\r?\n)##\s+Leftovers\s*(?:\r?\n|$)/i.exec(text);
  if (!heading) return { ok: false, reason: "leftovers_block_missing" };
  const body = text.slice(heading.index + heading[0].length);
  const fence = /```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```/i.exec(body);
  if (!fence) return { ok: false, reason: "leftovers_block_invalid" };
  let parsed;
  try {
    parsed = JSON.parse(fence[1]);
  } catch {
    return { ok: false, reason: "leftovers_block_invalid" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray(parsed.tasks)) {
    return { ok: false, reason: "leftovers_block_invalid" };
  }
  return { ok: true, count: parsed.tasks.length };
}

// `askedFile` is named for the file the prompt actually interpolates, and `askedCount` is a number
// rather than the list itself, so there is no parameter here that can carry agent-authored text onto
// a command line by accident.
function orchestratorPrompt({ dir, runNo, repo, verdictFile, askedFile = null, askedCount = 0 }) {
  const parts = [
    "Use the orchestration skill and follow it exactly. You are the Orchestrator.",
    `Run directory: ${dir}. Run number: ${runNo}. Repository: ${repo}.`,
    `The verdict to implement is at ${verdictFile}; copy it to source-verdict.md and never edit it.`,
    "Divide the work into tasks, one worktree and branch per task, and drive the roles with the run-role script.",
    "You merge when review and cross-verification pass. You never edit a file yourself: diagnose a failed merge and send it back to an implementer.",
    // The status line is a machine contract, and it has been broken once: an outcome written as a
    // markdown heading was read as "unknown" and a shipped run was reported as stopped.
    "Finish with exactly one outcome.md whose FIRST line after the title is exactly `status: <value>` —",
    "a bare lowercase line, no heading, no bold, no backticks — where <value> is one of shipped,",
    "escalated, failed-procedural, stopped. Write any prettier restatement below it, not instead of it.",
  ];
  if (askedFile && askedCount > 0) {
    // The chain brake, delivered as a path rather than as text — the same shape rolePrompt already
    // uses for a brief, and for the same reason.
    //
    // The questions used to be interpolated here at full length, and every one of them is
    // AGENT-AUTHORED FREE TEXT: the only such text this system has ever put on a command line. Two
    // guards written for machine-generated strings stand in front of the launch, and ordinary prose
    // trips both. assertShellSafe refuses ANY '%' in ANY argument on win32 — before the length check
    // and naming the whole vector rather than the argument that carried it — so "the cache hit rate
    // sits near 40%" refused the entire stage. assertPromptSane, which is not win32-only, refuses
    // /\bNaN\b|\bundefined\b|\[object Object\]/ anywhere in the prompt under the reason
    // `prompt_interpolation_broken` — so a question about a finder that returns `undefined` refused
    // the stage AND named a driver interpolation bug that does not exist, destroying the diagnosis
    // that guard exists to buy. Both were latent while the ceiling was 2000, because a single
    // question already measured over it and the length check refused first.
    //
    // Sanitizing was tried and is not the answer. Rendering '%' as the word "percent" turns `i % 2`
    // into "i percent 2", `%TEMP%` into "percent TEMP percent" and `50%%` into "50 percent percent",
    // in a codebase whose subject IS cmd.exe percent expansion — so the escalation questions most
    // likely to matter are exactly the ones it corrupts, and a brake list whose words were altered
    // is worse than no list: the orchestrator compares its next question against text nobody wrote.
    //
    // A path costs the same whether the list holds one question or fifty, and the questions reach
    // the file byte for byte.
    parts.push(
      `Before escalating anything, read ${askedFile}: the ${askedCount} question(s) this chain has already sent to the committee, in full.`,
      "Do not escalate any of them again: decide it yourself, record the repeat in decisions.md, and continue.",
      "That is enforced from the escalation file you write, not from this sentence — a repeat stops the chain.",
    );
  }
  parts.push("Do not ask the user anything: nobody is watching. Decide, record the decision, and continue.");
  return parts.join(" ");
}

// The escalated question is agent-authored free text, lifted out of escalation-*.md. It reaches the
// next orchestrator through a file (see orchestratorPrompt) and never through an argument vector, so
// nothing here rewrites it: the words the agent wrote are the words the next agent reads, and the
// words `alreadyAsked` compares. The cap below bounds the file and the chain log, not a command line.
function escalationQuestion(dir) {
  const files = existsSync(dir)
    ? readdirSync(dir).filter((f) => /^escalation-\d+\.md$/.test(f)).sort()
    : [];
  if (files.length === 0) return null;
  const text = readFileSync(path.join(dir, files[files.length - 1]), "utf8");
  // Prefer an explicit "Question" section; fall back to the first non-empty line.
  const m = /##\s*Question\s*\n+([\s\S]*?)(\n##|\n*$)/i.exec(text);
  const raw = m ? m[1] : text;
  const joined = raw.split("\n").map((l) => l.trim()).filter(Boolean).join(" ");
  return joined.slice(0, 400) || null;
}

// Two questions are the same when they ask about the same thing, which no string comparison settles
// reliably. The test below errs toward "same" on purpose: a false match costs one orchestrator
// decision, a false miss costs a whole judgement and risks the ping-pong the brake exists to
// prevent.
//
// Measured as the overlap coefficient — shared content words over the *smaller* set — not as a
// fraction of the new question. Dividing by the new question failed a real case: a second
// escalation that restated the first with more context scored 0.45 and slipped through, because
// the extra context inflated the denominator. The smaller set is the right denominator when one
// phrasing is simply more verbose than the other.
const QUESTION_STOPWORDS = new Set([
  "should", "would", "could", "given", "that", "than", "this", "with", "from", "what", "when",
  "where", "does", "about", "rather", "since", "then", "they", "have", "been", "there", "these",
  "those", "other", "which", "while", "because", "therefore", "instead", "whether", "either",
  "ones", "thing", "things", "make", "made", "does", "doing", "still", "just", "also", "into",
]);

// Crude suffix stripping, not real stemming. It exists because one phrasing says "throw" and
// "return" where another says "throwing" and "returning", and without it those score as different
// words — which let a genuinely identical question through the brake in testing.
function stem(w) {
  if (w.length > 5 && w.endsWith("ing")) return w.slice(0, -3);
  if (w.length > 5 && w.endsWith("ed")) return w.slice(0, -2);
  if (w.length > 5 && w.endsWith("ly")) return w.slice(0, -2);
  if (w.length > 5 && w.endsWith("es")) return w.slice(0, -2);
  if (w.length > 4 && w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
  return w;
}

function questionWords(text) {
  return new Set(
    String(text)
      .toLowerCase()
      .replace(/[^a-z0-9 ]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length > 3 && !QUESTION_STOPWORDS.has(w))
      .map(stem),
  );
}

function alreadyAsked(question, asked) {
  const a = questionWords(question);
  if (a.size === 0) return false;
  for (const prev of asked) {
    const b = questionWords(prev);
    if (b.size === 0) continue;
    let shared = 0;
    for (const w of a) if (b.has(w)) shared += 1;
    if (shared / Math.min(a.size, b.size) >= 0.5) return true;
  }
  return false;
}

// ---------------------------------------------------------------- log

function log(chainLog, line) {
  const stamp = new Date().toISOString().replace("T", " ").slice(0, 19);
  appendFileSync(chainLog, `- ${stamp}  ${line}\n`);
  process.stdout.write(`${line}\n`);
}

// ---------------------------------------------------------------- main

function fail(reason, message) {
  process.stdout.write(JSON.stringify({ result: "failure", reason, message }, null, 2) + "\n");
  process.exit(1);
}

function parseArgs(argv) {
  const o = {
    maxJudgements: DEFAULT_MAX_JUDGEMENTS,
    judgementTimeout: DEFAULT_JUDGEMENT_TIMEOUT,
    runTimeout: DEFAULT_RUN_TIMEOUT,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const take = () => argv[++i];
    if (a === "--problem") o.problem = take();
    else if (a === "--repo") o.repo = take();
    else if (a === "--project") o.project = take();
    else if (a === "--max-judgements") o.maxJudgements = Number(take());
    else if (a === "--judgement-timeout") o.judgementTimeout = take();
    else if (a === "--run-timeout") o.runTimeout = take();
    else if (a === "--detach") o.detach = true;
    else if (a === "--from-judgement") {
      o.fromJudgement = take();
      if (!o.fromJudgement) fail("bad_argument", "--from-judgement <absolute-dir> is required.");
    }
    else fail("bad_argument", `Unknown argument: ${a}`);
  }
  return o;
}

/**
 * Re-launches this driver as a process of its own and returns.
 *
 * A chain takes tens of minutes; the thing that starts it usually does not live that long. Invoked
 * as `/arbiter-loop` from a chat, this script runs as a shell command of that agent's session, so it
 * is a child of the agent — and when the agent goes, it goes. That happened: an agent was archived
 * mid-run and the driver died with it, after the finder and both implementers had finished but
 * before any review. The work survived only because it was already on disk.
 *
 * Detaching is the same mechanism the plugin's Start tab uses, moved in here so it does not depend
 * on the caller knowing which shell it is in or how that shell detaches. Output goes to a log beside
 * the problem file, because a detached process that fails has nowhere else to say so.
 */
function relaunchDetached(argv) {
  const log = process.env.ARBITER_LOOP_LOG || `${argv[argv.indexOf("--problem") + 1]}.log`;
  const fd = openSync(log, "a");
  const env = { ...process.env };
  delete env.PASEO_AGENT_ID;
  delete env.PASEO_AGENT_CWD;
  // Paseo documents this variable as an alternative to --workspace. It would bind the detached
  // driver's stages to the invoking conversation's workspace just as the agent context does.
  delete env.PASEO_WORKSPACE_ID;
  const child = spawn(
    process.execPath,
    [fileURLToPath(import.meta.url), ...argv.filter((a) => a !== "--detach")],
    { detached: true, stdio: ["ignore", fd, fd], windowsHide: true, env },
  );
  child.unref();
  return { result: "detached", pid: child.pid ?? null, log };
}

async function main() {
  const argv = process.argv.slice(2);
  const o = parseArgs(argv);
  if (!o.problem) fail("bad_argument", "--problem <file> is required.");
  if (!o.repo) fail("bad_argument", "--repo <path> is required.");
  o.problem = path.resolve(o.problem);
  o.repo = path.resolve(o.repo);
  if (o.fromJudgement !== undefined) {
    if (!path.isAbsolute(o.fromJudgement)) {
      fail("adopted_judgement_not_absolute", `--from-judgement must be absolute: ${o.fromJudgement}`);
    }
    o.fromJudgement = path.resolve(o.fromJudgement);
  }
  if (!existsSync(o.problem)) fail("problem_missing", o.problem);
  if (!existsSync(o.repo)) fail("repo_missing", o.repo);
  for (const [name, p] of [["problem", o.problem], ["repo", o.repo]]) {
    if (!isPathShellSafe(p)) fail(`${name}_unsafe`, `${p} contains a character the command line cannot carry safely.`);
  }
  if (repoInsidePaseoWorktrees(o.repo)) {
    fail(
      "repo_inside_paseo_worktrees",
      `--repo must not resolve inside ${path.join(homedir(), ".paseo", "worktrees")}: ${o.repo}`,
    );
  }

  if (o.fromJudgement !== undefined) {
    if (!isPathShellSafe(o.fromJudgement)) {
      fail("adopted_judgement_unsafe", `${o.fromJudgement} contains a character the command line cannot carry safely.`);
    }
    const adoption = validateAdoption(o.fromJudgement, o.project);
    if (!adoption.ok) fail(adoption.reason, adoption.message);
    o.fromJudgement = adoption.dir;
    o.adoption = adoption;
    const usedBy = existingRunReferencesJudgement(adoptionRunRoot(adoption), adoption);
    if (usedBy) {
      fail(
        "adopted_judgement_already_used",
        `adoption refused: ${path.basename(adoption.dir)} is already referenced by ${usedBy.dir}`,
      );
    }
  }

  // Validate first, detach second: a bad argument should be reported to the caller that can still
  // read it, not written to a log nobody knows to open.
  const cfg = loopConfig();
  const modeError = loopConfigModeError(cfg);
  if (modeError) fail(modeError.reason, modeError.message);
  const fastError = loopConfigFastError(cfg);
  if (fastError) fail(fastError.reason, fastError.message);
  if (o.detach) return relaunchDetached(argv);

  return runChain(o);
}

// The chain, with its two stages injectable.
//
// `runStage` is the seam. In production it spawns a real agent and waits for that stage's terminal
// file; a test passes a stub that writes one, which is the only way to exercise a path — an
// escalation reopening a judgement — that depends on an agent choosing to escalate. Everything the
// driver itself decides (which stage runs next, when a question is a repeat, when to stop) is the
// same code in both cases.
export async function runChain(o, { runStage = runDriver } = {}) {
  const repo = path.resolve(o.repo);
  if (repoInsidePaseoWorktrees(repo)) {
    return {
      result: "failure",
      status: "failed",
      reason: "repo_inside_paseo_worktrees",
      message: `--repo must not resolve inside ${path.join(homedir(), ".paseo", "worktrees")}: ${repo}`,
    };
  }

  let adoption = null;
  if (o.fromJudgement !== undefined) {
    adoption = o.adoption && o.adoption.ok
      ? o.adoption
      : validateAdoption(o.fromJudgement, o.project);
    if (!adoption.ok) {
      return { result: "failure", status: "failed", reason: adoption.reason, message: adoption.message };
    }
  }

  const project = adoption ? adoption.project : o.project || path.basename(repo);
  if (adoption && o.project && o.project !== project) {
    return {
      result: "failure",
      status: "failed",
      reason: "adoption_project_mismatch",
      message: `--project ${o.project} conflicts with adopted project ${project}`,
    };
  }
  const cfg = loopConfig();
  const judgeRoot = adoption ? adoption.judgeRoot : path.join(documentsRoot(), "Committee", project);
  const runRoot = adoption ? adoptionRunRoot(adoption) : path.join(documentsRoot(), "Orchestration", project);
  mkdirSync(judgeRoot, { recursive: true });
  mkdirSync(runRoot, { recursive: true });

  const chainLog = path.join(judgeRoot, `chain-${new Date().toISOString().slice(0, 10)}.md`);
  if (!existsSync(chainLog)) writeFileSync(chainLog, `# Chain log — ${project}\n\n`);
  log(chainLog, `chain start: problem=${path.basename(o.problem)} repo=${repo}`);

  const asked = [];
  const links = [];
  let seed = null;

  // Validate only the production seam; a stubbed test must not depend on operator configuration.
  if (runStage === runDriver) {
    const modeError = loopConfigModeError(cfg);
    if (modeError) {
      return await finish(chainLog, "failed", `${modeError.reason}: ${modeError.message}`, links);
    }
    const fastError = loopConfigFastError(cfg);
    if (fastError) {
      return await finish(chainLog, "failed", `${fastError.reason}: ${fastError.message}`, links, fastError.reason);
    }
  }

  if (adoption) {
    const usedBy = existingRunReferencesJudgement(runRoot, adoption);
    if (usedBy) {
      return await finish(
        chainLog,
        "failed",
        `adoption refused: ${path.basename(adoption.dir)} is already referenced by ${usedBy.dir}`,
        links,
        "adopted_judgement_already_used",
      );
    }
  }

  for (let j = 1; j <= o.maxJudgements; j++) {
    // ---- committee
    let jdir;
    let jn;
    let adoptedThisIteration = false;
    if (j === 1 && adoption) {
      jdir = adoption.dir;
      jn = adoption.n;
      adoptedThisIteration = true;
      log(chainLog, `judgement ${jidOf(jn)} adopted from ${jdir}`);
    } else {
      const allocated = nextNumberedDir(judgeRoot, "judgement");
      jdir = allocated.dir;
      jn = allocated.n;
      log(chainLog, `judgement ${jidOf(jn)} opened at ${jdir}`);
    }

    let jres = { ok: true };
    if (!adoptedThisIteration) {
      const jprompt = arbiterPrompt({ dir: jdir, n: jn, problemFile: o.problem, repo, seed });
      jres = await runStage({
        kind: "arbiter",
        prompt: jprompt,
        cwd: jdir,
        labels: [`chain=${project}`, `stage=arbiter`, `judgement=${jidOf(jn)}`],
        title: `Loop Arbiter J${String(jn).padStart(3, "0")}`,
        timeout: o.judgementTimeout,
        cfg: cfg.arbiter,
        // The seat labels spawn-round.mjs puts on members; the stage agent itself carries
        // chain/stage and can never match its own probe.
        innerLabels: [`repo=${project}`, `judgement=${jidOf(jn)}`],
        isDone: () => committeeTerminal(jdir, jn) !== null && committeeReady(jdir, jn).ok,
      });
    }

    const terminal = committeeTerminal(jdir, jn);
    if (!jres.ok && !terminal) {
      log(chainLog, `judgement ${jidOf(jn)} produced no terminal file (${jres.reason})`);
      return await finish(chainLog, "failed", `arbiter produced no terminal file: ${jres.reason}`, links);
    }
    if (!terminal) return await finish(chainLog, "failed", "terminal_file_missing: arbiter stage ended without a terminal file", links);
    const ready = !jres.ok ? await waitForCommitteeReady(jdir, jn) : committeeReady(jdir, jn);
    if (!ready.ok) {
      log(
        chainLog,
        `judgement ${jidOf(jn)} found terminal ${terminal.file} (${terminal.kind}) but discarded it: readiness gate ${ready.reason}`,
      );
      return await finish(
        chainLog,
        "failed",
        `judgement ${jidOf(jn)} is not ready: ${ready.reason}`,
        links,
        ready.reason,
      );
    }
    links.push({ kind: "judgement", id: jidOf(jn), dir: jdir, outcome: terminal.kind });
    log(chainLog, `judgement ${jidOf(jn)} → ${terminal.file}`);

    if (terminal.kind === "error") {
      return await finish(chainLog, "stopped", `committee ended with ${terminal.file}`, links);
    }
    if (terminal.kind === "handoff") {
      // needs-evidence stays inside the committee: the check is one observation, and its result
      // seeds the next judgement. The driver does not run it; it hands the file forward.
      seed = terminal.path;
      log(chainLog, `judgement ${jidOf(jn)} needs evidence; seeding the next judgement from it`);
      continue;
    }

    // ---- orchestration
    const { dir: rdir, n: rn } = nextNumberedDir(runRoot, "run");
    log(chainLog, `run ${rn} opened at ${rdir}`);
    // The brake list is written to disk before the stage launches, by the driver rather than by the
    // agent — the same discipline as every other decision here: trust files, not what an agent
    // reports about itself. Each run gets its own copy, so a human reading run-NNN afterwards sees
    // exactly what that orchestrator was told, and no run has to reach into an earlier run's
    // directory to find out.
    let askedFile = null;
    if (asked.length > 0) {
      askedFile = path.join(rdir, "asked-questions.md");
      writeFileSync(
        askedFile,
        "# Questions already sent to the committee in this chain\n\n" +
          "Do not escalate any of these again. If you reach one, decide it yourself and record it in\n" +
          "decisions.md as a repeat. Escalating one anyway stops the chain.\n\n" +
          asked.map((q, i) => `${i + 1}. ${q}`).join("\n\n") +
          "\n",
      );
      log(chainLog, `run ${rn} carries the ${asked.length}-question brake list at ${askedFile}`);
    }
    const rprompt = orchestratorPrompt({
      dir: rdir,
      runNo: rn,
      repo: o.repo,
      verdictFile: terminal.path,
      askedFile,
      askedCount: asked.length,
    });
    const rres = await runStage({
      kind: "orchestrator",
      prompt: rprompt,
      cwd: rdir,
      labels: [`chain=${project}`, `stage=orchestrator`, `run=r${String(rn).padStart(3, "0")}`],
      title: `Loop Orchestrator R${String(rn).padStart(3, "0")}`,
      timeout: o.runTimeout,
      cfg: cfg.orchestrator,
      // The dispatch labels run-role.mjs puts on roles; the stage agent itself carries
      // chain/stage and can never match its own probe.
      innerLabels: [`project=${project}`, `run=r${String(rn).padStart(3, "0")}`],
      isDone: () => orchestrationOutcome(rdir) !== null,
    });
    const outcome = orchestrationOutcome(rdir);
    if (!outcome) {
      log(chainLog, `run ${rn} produced no outcome file (${rres.reason})`);
      return await finish(chainLog, "failed", `orchestrator produced no outcome file: ${rres.reason}`, links);
    }
    links.push({ kind: "run", id: `r${String(rn).padStart(3, "0")}`, dir: rdir, outcome: outcome.status });
    log(chainLog, `run ${rn} → ${outcome.status}`);

    if (outcome.status === "shipped") {
      const leftovers = parseLeftovers(outcome);
      if (!leftovers.ok) {
        log(
          chainLog,
          `warning: run ${rn} shipped without a readable ## Leftovers block (${leftovers.reason}); leftover count unavailable`,
        );
        return await finish(chainLog, "shipped", `run ${rn} merged its work; leftover count unavailable`, links);
      }
      return await finish(chainLog, "shipped", `run ${rn} merged its work; ${leftovers.count} leftover(s)`, links);
    }
    if (outcome.status !== "escalated") {
      return await finish(chainLog, "stopped", `run ${rn} ended as ${outcome.status}`, links);
    }

    const question = escalationQuestion(rdir);
    if (!question) {
      return await finish(chainLog, "failed", `run ${rn} escalated without a readable question`, links);
    }
    if (alreadyAsked(question, asked)) {
      // The brake. The orchestrator was told not to do this; if it did anyway, the driver refuses
      // to spend a judgement on an answer the committee has already given.
      log(chainLog, `run ${rn} escalated a question already asked in this chain; refusing to reopen`);
      return await finish(chainLog, "stopped", "escalated a question the committee has already answered", links);
    }
    asked.push(question);
    seed = path.join(rdir, readdirSync(rdir).filter((f) => /^escalation-\d+\.md$/.test(f)).sort().pop());
    log(chainLog, `run ${rn} escalated: ${question.slice(0, 120)}`);
  }

  return await finish(chainLog, "stopped", `reached the ${o.maxJudgements}-judgement cap`, links);
}

// Returns rather than exits: the process boundary belongs to main(), so runChain stays callable
// from a test without taking the process down with it.
async function finish(chainLog, status, message, links, reason = null) {
  log(chainLog, `chain end: ${status} — ${message}`);
  return {
    result: status === "failed" ? "failure" : "success",
    status,
    message,
    ...(reason ? { reason } : {}),
    links,
    chainLog,
  };
}

// Only run the CLI when this file is the entry point, not when a test imports runChain.
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main()
    .then((out) => {
      process.stdout.write(JSON.stringify(out, null, 2) + "\n");
      process.exit(out.status === "shipped" ? 0 : out.status === "failed" ? 1 : 0);
    })
    .catch((e) => fail("internal_error", String(e && e.stack ? e.stack : e)));
}
