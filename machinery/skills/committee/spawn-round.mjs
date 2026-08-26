#!/usr/bin/env node
// Committee spawn script — Paseo transport.
//
// The Arbiter calls this and never calls `paseo` itself. This file is the only place that knows
// which provider and model sits in C1 and C2; every answer it prints back is blinded.
//
//   node spawn-round.mjs --dir <judgement-dir> --judgement N --round N [--seat c1]
//   node spawn-round.mjs --dir <judgement-dir> --judgement N --round N --submissions
//   node spawn-round.mjs --dir <judgement-dir> --judgement N --round N --liveness
//   node spawn-round.mjs --dir <judgement-dir> --judgement N --archive [--round N] [--seat c1]
//   node spawn-round.mjs --dir <judgement-dir> --judgement N --round N --stop-round [--seat c1]
//   node spawn-round.mjs --dir <judgement-dir> --judgement N --disclose-seats
//
// Output is always one JSON object on stdout.

import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  appendFileSync,
  renameSync,
  unlinkSync,
  openSync,
  closeSync,
  statSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

// One shared transport for committee, orchestration, and the loop. Imported by absolute path so a
// skill installed into several provider homes still uses exactly one copy. Everything in it was
// paid for in a live failure; see the file's own comments.
const LIB = path.join(process.env.COMMITTEE_HOME || path.join(homedir(), ".committee"), "lib", "paseo-transport.mjs");
const T = await import(pathToFileURL(LIB).href);
const {
  resolvePaseo, runPaseo, assertShellSafe, isPathShellSafe,
  lastJsonObject, readAgentState, inspectAgent, awaitCompletion, parseDuration, staggerSameProvider,
  SPAWN_STAGGER_MS, findAgentByLabels, assertFastMode,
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

const SEATS = ["c1", "c2"];
const STUB_MARKER = "<!-- committee-member evidence stub";
const DEFAULT_TIMEOUT = "45m";
// ---------------------------------------------------------------- configuration

function committeeHome() {
  return process.env.COMMITTEE_HOME || path.join(homedir(), ".committee");
}

function seatsConfigPath() {
  return process.env.COMMITTEE_SEATS || path.join(committeeHome(), "seats.json");
}

function readSeatsConfig() {
  const p = seatsConfigPath();
  if (!existsSync(p)) {
    fail("seats_config_missing", `No seat configuration at ${p}. Copy seats.example.json to it.`);
  }
  let cfg;
  try {
    cfg = JSON.parse(readFileSync(p, "utf8"));
  } catch (e) {
    fail("seats_config_unreadable", `${p}: ${e.message}`);
  }
  for (const seat of SEATS) {
    if (!cfg[seat] || typeof cfg[seat].provider !== "string" || !cfg[seat].provider.trim()) {
      fail("seats_config_invalid", `Seat ${seat} needs a provider in ${p}.`);
    }
  }
  for (const seat of SEATS) {
    const fast = assertFastMode(cfg[seat].fast, `${seat}.fast`);
    if (!fast.ok) fail("seats_config_invalid", `${p}: ${fast.reason}: ${fast.detail}`);
  }
  return cfg;
}

// Seat composition is pinned at first spawn and reused for later rounds. It lives beside the seat
// config, never inside the judgement directory: an Arbiter diagnosing a failed round reads the
// judgement directory, and a pin stored there leaks composition.
function pinPath(dir, judgement) {
  const repo = path.basename(path.dirname(path.resolve(dir))) || "unknown";
  return path.join(committeeHome(), "pins", repo, `judgement-${String(judgement).padStart(3, "0")}.json`);
}

function loadOrCreatePin(dir, judgement) {
  const p = pinPath(dir, judgement);
  if (existsSync(p)) {
    try {
      const pin = JSON.parse(readFileSync(p, "utf8"));
      pin.agents ||= {};
      pin.reservations ||= {};
      for (const seat of SEATS) {
        const fast = assertFastMode(pin.seats?.[seat]?.fast, `pin.seats.${seat}.fast`);
        if (!fast.ok) fail("pin_fast_invalid", `${p}: ${fast.reason}: ${fast.detail}`);
      }
      return pin;
    } catch (e) {
      if (e && e.reason === "pin_fast_invalid") throw e;
      fail("pin_unreadable", `${p}: ${e.message}`);
    }
  }
  const cfg = readSeatsConfig();
  const pin = { version: 1, judgement: Number(judgement), seats: {}, agents: {}, reservations: {}, disclosed: false };
  for (const seat of SEATS) {
    const s = cfg[seat];
    pin.seats[seat] = {
      provider: String(s.provider).trim(),
      model: s.model ? String(s.model).trim() : null,
      thinking: s.thinking ? String(s.thinking).trim() : null,
      mode: s.mode ? String(s.mode).trim() : null,
      fast: s.fast === true,
    };
  }
  savePin(dir, judgement, pin);
  return pin;
}

function savePin(dir, judgement, pin) {
  const p = pinPath(dir, judgement);
  mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(pin, null, 2) + "\n");
    renameSync(tmp, p);
  } catch (e) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      /* preserve the original write or rename failure */
    }
    throw e;
  }
}

const PIN_LOCK_WAIT_MS = 120000;
const PIN_LOCK_STALE_MS = 300000;

async function withPinLock(dir, judgement, work) {
  const lock = `${pinPath(dir, judgement)}.lock`;
  const deadline = Date.now() + PIN_LOCK_WAIT_MS;
  let fd = null;
  while (fd === null) {
    try {
      mkdirSync(path.dirname(lock), { recursive: true });
      fd = openSync(lock, "wx");
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      try {
        if (Date.now() - statSync(lock).mtimeMs > PIN_LOCK_STALE_MS) unlinkSync(lock);
      } catch {
        /* the owner may have released it between stat and unlink */
      }
      if (Date.now() >= deadline) return null;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  try {
    return await work();
  } finally {
    try {
      closeSync(fd);
    } finally {
      try {
        unlinkSync(lock);
      } catch {
        /* the stale-lock recovery may have removed it after a hard process failure */
      }
    }
  }
}

// ---------------------------------------------------------------- evidence state

function jidOf(judgement) {
  return `j${String(judgement).padStart(3, "0")}`;
}

function evidencePath(dir, round, seat) {
  return path.join(dir, `round-${round}`, seat, `evidence${round}-${seat}.md`);
}

// A seat counts as submitted only when the file is non-empty, is not the stub, and its `.done`
// sentinel exists. Anything weaker has, in a live run, been read as finished work that was not.
function submissionState(dir, round, seat) {
  const f = evidencePath(dir, round, seat);
  if (!existsSync(f)) return "missing";
  let body = "";
  try {
    body = readFileSync(f, "utf8");
  } catch {
    return "missing";
  }
  if (!body.trim()) return "missing";
  if (body.trimStart().startsWith(STUB_MARKER)) return "stub";
  if (!existsSync(`${f}.done`)) return "stub";
  return "submitted";
}

function memberSkillInstalled(provider) {
  const homes = {
    claude: [path.join(homedir(), ".claude", "skills", "committee-member", "SKILL.md")],
    codex: [path.join(homedir(), ".codex", "skills", "committee-member", "SKILL.md")],
    antigravity: [
      path.join(homedir(), ".gemini", "skills", "committee-member", "SKILL.md"),
      path.join(homedir(), ".agents", "skills", "committee-member", "SKILL.md"),
    ],
  };
  const list = homes[provider] || [path.join(homedir(), ".agents", "skills", "committee-member", "SKILL.md")];
  return list.some((p) => existsSync(p));
}

// ---------------------------------------------------------------- member dispatch

// Byte-identical for both seats apart from the seat id. The task names the installed skill and
// carries only the judgement directory, the round, and the seat: it never pastes the protocol, so
// the member can verify where its instructions came from.
// Kept to a single line on purpose: the prompt travels as one command-line argument, and a newline
// would truncate it. See winQuote above.
function memberPrompt(dir, round, seat) {
  return (
    `Use the committee-member skill and follow it exactly. ` +
    `Judgement directory: ${dir}. Round: ${round}. Your seat id: ${seat}. ` +
    `Read round-${round}/document-${round}.md in that directory and write your evidence to ` +
    `round-${round}/${seat}/evidence${round}-${seat}.md, then its .done sentinel. ` +
    `This is analysis only: do not edit the repository, its worktree, or any working file. ` +
    // Members run inside the daemon; a restart killed two runs before they could finish judging.
    `Never run "paseo daemon stop" or "paseo daemon restart", and never send a shutdown RPC: you are an agent inside that daemon, so stopping it kills you before it can start again and takes down every seat in this judgement. Every other paseo command is allowed. ` +
    `Do not read the committee skill; it is the Arbiter's guide, not yours.`
  );
}

const LAUNCH_TIMEOUT_MS = 60000;
const RESERVATION_SLACK_MS = 15000;
const RESERVATION_TTL_MS =
  LAUNCH_TIMEOUT_MS + (Number.isFinite(SPAWN_STAGGER_MS) ? Math.max(0, SPAWN_STAGGER_MS) : 0) + RESERVATION_SLACK_MS;

function seatKey(round, seat) {
  return `${round}:${seat}`;
}

function seatLabels(dir, jid, round, seat) {
  const repo = path.basename(path.dirname(path.resolve(dir))) || "unknown";
  return [`repo=${repo}`, `judgement=${jid}`, `round=${round}`, `seat=${seat}`];
}

function agentIdOf(agent) {
  if (!agent || typeof agent !== "object") return null;
  for (const key of ["id", "Id", "agentId", "agentID"]) {
    if (typeof agent[key] === "string" && agent[key]) return agent[key];
  }
  return null;
}

function pinAgentId(entry) {
  if (typeof entry === "string" && entry) return entry;
  return agentIdOf(entry);
}

function agentStatusOf(agent) {
  if (!agent || typeof agent !== "object") return null;
  const status = agent.status ?? agent.Status;
  return typeof status === "string" && status.trim() ? status.trim().toLowerCase() : null;
}

// Only explicitly terminal states are replaceable. A new or malformed status must occupy the seat
// until someone can inspect it, because treating an unknown live state as dead launches a duplicate.
const REPLACEABLE_AGENT_STATUSES = new Set(["idle", "closed", "complete", "completed", "archived"]);

function isLiveAgentStatus(status) {
  return typeof status !== "string" || !REPLACEABLE_AGENT_STATUSES.has(status.trim().toLowerCase());
}

function livenessStatus(status) {
  const normalized = typeof status === "string" ? status.trim().toLowerCase() : status;
  if (normalized === "running") return "alive";
  if (normalized === "permission") return "stalled";
  return isLiveAgentStatus(normalized) ? "unknown" : "dead";
}

async function inspectedAgentStatus(agentId) {
  try {
    const state = readAgentState(await inspectAgent(agentId));
    return {
      status: typeof state.status === "string" && state.status.trim() ? state.status.trim().toLowerCase() : null,
      error: state.error,
    };
  } catch {
    return { status: null, error: "unreadable" };
  }
}

function reserveLaunch({ dir, judgement, round, seat, pin }) {
  const nonce = `${Date.now().toString(36)}-${process.pid}-${randomUUID()}`;
  const labels = [...seatLabels(dir, jidOf(judgement), round, seat), `nonce=${nonce}`];
  pin.reservations ||= {};
  pin.reservations[seatKey(round, seat)] = {
    nonce,
    labels,
    createdAt: Date.now(),
  };
  savePin(dir, judgement, pin);
  return { nonce, labels };
}

async function recordAgent({ dir, judgement, round, seat, pin, agentId }) {
  const key = seatKey(round, seat);
  const current = await withPinLock(dir, judgement, async () => {
    const latest = loadOrCreatePin(dir, judgement);
    latest.agents[key] = agentId;
    const reservation = latest.reservations && latest.reservations[key];
    if (reservation && typeof reservation === "object") reservation.agentId = agentId;
    savePin(dir, judgement, latest);
    return latest;
  });
  if (!current) throw new Error("pin lock unavailable");
  pin.agents = current.agents;
  pin.reservations = current.reservations;
}

async function releaseReservation({ dir, judgement, round, seat, pin, nonce }) {
  const key = seatKey(round, seat);
  const current = await withPinLock(dir, judgement, async () => {
    const latest = loadOrCreatePin(dir, judgement);
    const reservation = latest.reservations && latest.reservations[key];
    if (reservation && typeof reservation === "object" && (!nonce || reservation.nonce === nonce)) {
      delete latest.reservations[key];
      savePin(dir, judgement, latest);
    }
    return latest;
  });
  if (!current) throw new Error("pin lock unavailable");
  pin.agents = current.agents;
  pin.reservations = current.reservations;
}

async function restampReservation({ dir, judgement, round, seat, pin, nonce }) {
  const key = seatKey(round, seat);
  const current = await withPinLock(dir, judgement, async () => {
    const latest = loadOrCreatePin(dir, judgement);
    const reservation = latest.reservations && latest.reservations[key];
    if (!reservation || typeof reservation !== "object" || reservation.nonce !== nonce) return null;
    reservation.createdAt = Date.now();
    savePin(dir, judgement, latest);
    return latest;
  });
  if (!current) throw new Error("launch reservation missing or pin lock unavailable");
  pin.agents = current.agents;
  pin.reservations = current.reservations;
}

async function guardSeat({ dir, judgement, round, seat, pin }) {
  const key = seatKey(round, seat);
  const priorId = pinAgentId(pin.agents[key]);
  let priorDecision = null;

  if (priorId) {
    const prior = await inspectedAgentStatus(priorId);
    if (!prior.status) {
      priorDecision = { status: "alreadyRunning", agentId: priorId, detail: "unreadable" };
    } else if (isLiveAgentStatus(prior.status)) {
      priorDecision = { status: "alreadyRunning", agentId: priorId, detail: prior.status };
    }
  }

  let sweep;
  try {
    sweep = await findAgentByLabels(seatLabels(dir, jidOf(judgement), round, seat));
  } catch {
    sweep = { status: "error" };
  }

  if (!sweep || sweep.status === "error") {
    return priorDecision || { status: "alreadyRunning", detail: "unreadable" };
  }
  if (sweep.status === "ambiguous") {
    if (!Array.isArray(sweep.agents) || sweep.agents.length === 0) {
      return { status: "alreadyRunning", detail: "ambiguous" };
    }
    const live = [];
    for (const candidate of sweep.agents) {
      const candidateId = agentIdOf(candidate);
      let candidateStatus = agentStatusOf(candidate);
      if (candidateId && !candidateStatus) candidateStatus = (await inspectedAgentStatus(candidateId)).status;
      if (!candidateStatus || isLiveAgentStatus(candidateStatus)) {
        live.push({ agentId: candidateId, detail: candidateStatus || "unreadable" });
      }
    }
    if (live.length > 1) return { status: "alreadyRunning", detail: "ambiguous" };
    if (live.length === 1) {
      return {
        status: "alreadyRunning",
        ...(live[0].agentId ? { agentId: live[0].agentId } : {}),
        detail: live[0].detail,
      };
    }
  }
  if (sweep.status !== "none" && sweep.status !== "found" && sweep.status !== "ambiguous") {
    return priorDecision || { status: "alreadyRunning", detail: "unreadable" };
  }
  if (sweep.status === "found") {
    const foundId = agentIdOf(sweep.agent);
    if (!foundId) return priorDecision || { status: "alreadyRunning", detail: "unreadable" };
    let foundStatus = agentStatusOf(sweep.agent);
    if (!foundStatus) foundStatus = (await inspectedAgentStatus(foundId)).status;
    if (!foundStatus) {
      return priorDecision || { status: "alreadyRunning", agentId: foundId, detail: "unreadable" };
    }
    if (isLiveAgentStatus(foundStatus)) {
      return { status: "alreadyRunning", agentId: foundId, detail: foundStatus };
    }
  }

  if (priorDecision) return priorDecision;

  // A reservation closes the small interval between the label sweep and the background launch. A
  // fresh reservation is presumed live; an old one gets a nonce-specific sweep before it is cleared.
  const reservation = pin.reservations && pin.reservations[key];
  if (reservation && typeof reservation === "object" && !priorDecision) {
    const createdAt = Number(reservation.createdAt);
    const fresh = !Number.isFinite(createdAt) || Date.now() - createdAt < RESERVATION_TTL_MS;
    if (fresh) return { status: "alreadyRunning", detail: "reserved" };

    let recovery;
    try {
      recovery = await findAgentByLabels([
        ...seatLabels(dir, jidOf(judgement), round, seat),
        `nonce=${reservation.nonce}`,
      ]);
    } catch {
      recovery = { status: "error" };
    }
    if (!recovery || recovery.status === "error") {
      return { status: "alreadyRunning", detail: "unreadable" };
    }
    if (recovery.status === "ambiguous") {
      if (!Array.isArray(recovery.agents) || recovery.agents.length === 0) {
        return { status: "alreadyRunning", detail: "ambiguous" };
      }
      const live = [];
      for (const candidate of recovery.agents) {
        const candidateId = agentIdOf(candidate);
        let candidateStatus = agentStatusOf(candidate);
        if (candidateId && !candidateStatus) candidateStatus = (await inspectedAgentStatus(candidateId)).status;
        if (!candidateStatus || isLiveAgentStatus(candidateStatus)) {
          live.push({ agentId: candidateId, detail: candidateStatus || "unreadable" });
        }
      }
      if (live.length > 1) return { status: "alreadyRunning", detail: "ambiguous" };
      if (live.length === 1) {
        return {
          status: "alreadyRunning",
          ...(live[0].agentId ? { agentId: live[0].agentId } : {}),
          detail: live[0].detail,
        };
      }
    }
    if (recovery.status === "found") {
      const recoveryId = agentIdOf(recovery.agent);
      if (!recoveryId) return { status: "alreadyRunning", detail: "unreadable" };
      let recoveryStatus = agentStatusOf(recovery.agent);
      if (!recoveryStatus) recoveryStatus = (await inspectedAgentStatus(recoveryId)).status;
      if (!recoveryStatus) return { status: "alreadyRunning", agentId: recoveryId, detail: "unreadable" };
      if (isLiveAgentStatus(recoveryStatus)) {
        return { status: "alreadyRunning", agentId: recoveryId, detail: recoveryStatus };
      }
    }
    delete pin.reservations[key];
    savePin(dir, judgement, pin);
  }

  return null;
}

function launchTimedOut(res) {
  return !!res && (res.timedOut === true || res.reason === "launch_timeout");
}

function archiveSucceeded(res) {
  if (!res || launchTimedOut(res)) return false;
  if ([res.reason, res.out, res.err].some((value) =>
    typeof value === "string" && /\bAGENT_ALREADY_ARCHIVED\b/i.test(value),
  )) return "alreadyArchived";
  if (res.code === 0) return "archived";
  return false;
}

async function spawnSeat({ dir, judgement, round, seat, pin, workspace, timeout, nonce, labels }) {
  const cfg = pin.seats[seat];
  if (!memberSkillInstalled(cfg.provider)) {
    try {
      await releaseReservation({ dir, judgement, round, seat, pin, nonce });
    } catch {
      // The reservation expires on its own; preserve the named pre-CLI failure.
    }
    return { seat, status: "member_skill_missing" };
  }
  if (cfg.fast === true && (!cfg.provider || !cfg.model)) {
    try {
      await releaseReservation({ dir, judgement, round, seat, pin, nonce });
    } catch {
      // The reservation expires on its own; preserve the named pre-CLI failure.
    }
    return {
      seat,
      status: "fast_mode_capability_unanswerable",
    };
  }
  const jid = `j${String(judgement).padStart(3, "0")}`;
  const launchLabels = labels || [...seatLabels(dir, jid, round, seat), `nonce=${nonce}`];
  const args = ["run", "--provider", cfg.provider];
  if (cfg.model) args.push("--model", cfg.model);
  if (cfg.thinking) args.push("--thinking", cfg.thinking);
  if (cfg.mode) args.push("--mode", cfg.mode);
  if (workspace) args.push("--workspace", workspace);
  args.push(
    "--cwd", dir,
    "--title", `Committee ${jid.toUpperCase()} R${round} ${seat.toUpperCase()}`,
  );
  for (const label of launchLabels) args.push("--label", label);
  args.push("-d", "--json", memberPrompt(dir, round, seat));

  if (cfg.fast !== true) {
    const safe = assertShellSafe(resolvePaseo(), args);
    if (!safe.ok) {
      // Loud and diagnosable. Delivering this silently would present as an ordinary no_evidence or
      // timeout, which points nowhere near the cause.
      try {
        await releaseReservation({ dir, judgement, round, seat, pin, nonce });
      } catch {
        // The reservation expires on its own; preserve the named pre-CLI failure.
      }
      return { seat, status: safe.reason, detail: safe.detail };
    }
  }

  // Both seats may share a provider, and two of its processes booting together corrupt the state
  // database they share. The committee staggered this by hand before the runner did it.
  await staggerSameProvider(cfg.provider);
  // The role deadline starts after the courtesy stagger, so waiting for another seat does not bill
  // against the member's working time.
  const deadlineMs = Date.now() + parseDuration(timeout);
  await restampReservation({ dir, judgement, round, seat, pin, nonce });
  let res;
  let fastError = null;
  if (cfg.fast === true) {
    try {
      const launched = await launchFastAgent(
        {
          fast: true,
          provider: cfg.provider,
          model: cfg.model,
          cwd: dir,
          initialPrompt: memberPrompt(dir, round, seat),
          title: `Committee ${jid.toUpperCase()} R${round} ${seat.toUpperCase()}`,
          labels: launchLabels,
          ...(cfg.thinking ? { thinking: cfg.thinking } : {}),
          ...(cfg.mode ? { mode: cfg.mode } : {}),
          ...(workspace ? { workspace } : {}),
        },
        { timeoutMs: LAUNCH_TIMEOUT_MS },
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
    res = await runPaseo(args, { timeoutMs: LAUNCH_TIMEOUT_MS });
  }
  const parsed = lastJsonObject(res.out);
  let agentId = parsed && typeof parsed.agentId === "string" ? parsed.agentId : null;
  if (launchTimedOut(res)) {
    let recovery;
    try {
      recovery = await findAgentByLabels(launchLabels);
    } catch {
      recovery = { status: "error" };
    }
    const recoveredId = recovery && recovery.status === "found" ? agentIdOf(recovery.agent) : null;
    if (!agentId) agentId = recoveredId;
    if (agentId) await recordAgent({ dir, judgement, round, seat, pin, agentId });
    return {
      seat,
      status: fastError?.reason || "launch_timeout",
      ...(agentId ? { agentId } : {}),
    };
  }
  if (agentId) {
    // Record the id before any evidence wait. A second invocation must see the member as soon as the
    // background launcher has made it exist, even if this invocation later dies waiting for output.
    await recordAgent({ dir, judgement, round, seat, pin, agentId });
  }
  if (fastError && !agentId) {
    try {
      await releaseReservation({ dir, judgement, round, seat, pin, nonce });
    } catch {
      // The reservation expires on its own; preserve the named bridge failure.
    }
    return {
      seat,
      status: fastError.reason || "fast_bridge_failed",
    };
  }
  if (res.code !== 0 && !agentId) {
    return { seat, status: "spawn_failed", detail: (res.err || res.out).trim().slice(0, 400) };
  }
  if (submissionState(dir, round, seat) === "submitted") return { seat, status: "submitted", agentId };

  // `paseo run` gives up the moment its agent raises a permission request and returns
  // status "permission". Members use non-interactive modes; the shared completion wait gives a short
  // grace period and then reports the named `blocked_on_permission` failure.
  if (!agentId) return { seat, status: "no_evidence", agentId };
  const status = await awaitSeatCompletion({ dir, round, seat, agentId, deadlineMs });
  return { seat, status, agentId };
}

// Thin wrapper over the shared `awaitCompletion`, which speaks in files: it returns "complete" /
// "stub_only" / "no_output" / "timeout" / "blocked_on_permission" and this maps those onto the
// seat vocabulary the Arbiter guide uses.
async function awaitSeatCompletion({ dir, round, seat, agentId, deadlineMs }) {
  const state = await awaitCompletion({
    file: evidencePath(dir, round, seat),
    stubMarker: STUB_MARKER,
    agentId,
    deadlineMs,
    // A member can be idle while a command it launched is still running; progress is measured
    // across the whole judgement directory rather than only its own seat folder.
    progressDir: dir,
  });
  if (state === "complete") return "submitted";
  if (state === "no_output") return "no_evidence";
  if (state === "blocked_on_permission") return "blocked_on_permission";
  return state; // stub_only | timeout
}

// ---------------------------------------------------------------- modes

async function modeSpawn(opts) {
  const { dir, judgement, round } = opts;
  let pin = loadOrCreatePin(dir, judgement);
  const wanted = opts.seat ? [opts.seat] : SEATS;

  const seats = {};
  const toLaunch = [];
  for (const seat of wanted) {
    if (submissionState(dir, round, seat) === "submitted") {
      // A sealed seat is finished, whatever any launcher said. Relaunching it once destroyed
      // evidence that had already landed.
      seats[seat] = { status: "alreadySubmitted" };
      continue;
    }
    // A seat that is still working is not a free seat. The sealed check above only catches a member
    // that already finished; one mid-round has written nothing but the stub, so it passed that test
    // and a second member launched onto the same evidence path. Observed live: new material arrived,
    // the Arbiter rewrote D1 and dispatched again, and four members ran in one round — two of them
    // reading a D1 that no longer existed, all four writing two files.
    let prepared;
    try {
      prepared = await withPinLock(dir, judgement, async () => {
        const currentPin = loadOrCreatePin(dir, judgement);
        const guard = await guardSeat({ dir, judgement, round, seat, pin: currentPin });
        if (guard) return { pin: currentPin, guard };
        mkdirSync(path.join(dir, `round-${round}`, seat), { recursive: true });
        return {
          pin: currentPin,
          launch: reserveLaunch({ dir, judgement, round, seat, pin: currentPin }),
        };
      });
    } catch {
      prepared = { pin, guard: { status: "alreadyRunning", detail: "unreadable" } };
    }
    if (!prepared) {
      seats[seat] = { status: "alreadyRunning", detail: "unreadable" };
      continue;
    }
    pin = prepared.pin;
    if (prepared.guard) {
      seats[seat] = prepared.guard;
      continue;
    }
    toLaunch.push({ seat, ...prepared.launch });
  }

  const results = await Promise.all(
    toLaunch.map(({ seat, ...launch }) =>
      spawnSeat({ ...opts, seat, pin, ...launch }).catch((e) => ({
        seat,
        status: "spawn_failed",
        detail: String(e.message),
      })),
    ),
  );
  for (const r of results) {
    const { seat, ...rest } = r;
    seats[seat] = rest;
  }
  await withPinLock(dir, judgement, async () => {
    const latest = loadOrCreatePin(dir, judgement);
    savePin(dir, judgement, latest);
  });

  const submitted = Object.values(seats).filter((s) => s.status === "submitted" || s.status === "alreadySubmitted");
  const result = submitted.length === wanted.length ? "success" : submitted.length > 0 ? "partial" : "failure";
  return { result, judgement: Number(judgement), round: Number(round), seats };
}

function modeSubmissions({ dir, round, judgement }) {
  const seats = {};
  for (const seat of SEATS) seats[seat] = { status: submissionState(dir, round, seat) };
  return { result: "success", judgement: Number(judgement), round: Number(round), seats };
}

// Liveness is only needed when a spawn call itself died; a normal round blocks until its members
// finish. Answers collapse to alive / dead / stalled / unknown so no provider reaches the Arbiter.
async function modeLiveness({ dir, judgement, round }) {
  const pin = loadOrCreatePin(dir, judgement);
  const seats = {};
  for (const seat of SEATS) {
    if (submissionState(dir, round, seat) === "submitted") {
      seats[seat] = { status: "submitted" };
      continue;
    }
    const agentId = pinAgentId(pin.agents[seatKey(round, seat)]);
    if (!agentId) {
      seats[seat] = { status: "dead" };
      continue;
    }
    // `readAgentState` separates "the agent says nothing useful" from "the agent could not be read
    // at all" — a missing agent answers with a valid `{"error":...}` object, which a bare Status
    // lookup cannot tell apart from a busy one. `inspectAgent` is what makes that object reachable:
    // a failing inspect prints it to stderr, not stdout.
    const state = readAgentState(await inspectAgent(agentId));
    const status = state.status;
    if (!status) seats[seat] = { status: "unknown", reason: state.error };
    else seats[seat] = { status: livenessStatus(status) };
  }
  return { result: "success", judgement: Number(judgement), round: Number(round), seats };
}

async function modeArchive({ dir, judgement, round, seat }) {
  const pin = loadOrCreatePin(dir, judgement);
  const seats = {};
  let failed = false;
  for (const key of Object.keys(pin.agents)) {
    const [r, s] = key.split(":");
    if (round && String(round) !== r) continue;
    if (seat && seat !== s) continue;
    const agentId = pinAgentId(pin.agents[key]);
    if (!agentId) {
      seats[key] = { status: "failure" };
      failed = true;
      continue;
    }
    try {
      const res = await runPaseo(["archive", agentId, "--force", "--json"], { timeoutMs: LAUNCH_TIMEOUT_MS });
      const archiveStatus = archiveSucceeded(res);
      seats[key] = { status: archiveStatus || "failure" };
      if (!archiveStatus) failed = true;
    } catch {
      seats[key] = { status: "failure" };
      failed = true;
    }
  }
  return { result: failed ? "failure" : "success", judgement: Number(judgement), seats };
}

// `archive --force` is Paseo's force-stop operation: it interrupts a running agent and then removes
// it from the active list. This mode finds the round by labels first, so it also catches an agent a
// timed-out launcher never managed to put into the pin.
async function modeStopRound({ dir, judgement, round, seat }) {
  const wanted = seat ? [seat] : SEATS;
  const seats = {};
  let failed = false;
  const pin = existsSync(pinPath(dir, judgement)) ? loadOrCreatePin(dir, judgement) : { agents: {} };

  for (const currentSeat of wanted) {
    let sweep;
    try {
      sweep = await findAgentByLabels(seatLabels(dir, jidOf(judgement), round, currentSeat));
    } catch {
      sweep = { status: "error" };
    }

    let sweepUnreadable = !sweep || sweep.status === "error";
    const labelCandidates = [];
    if (sweep && sweep.status === "found") {
      if (sweep.agent) labelCandidates.push(sweep.agent);
      else sweepUnreadable = true;
    } else if (sweep && sweep.status === "ambiguous") {
      if (Array.isArray(sweep.agents) && sweep.agents.length > 0) labelCandidates.push(...sweep.agents);
      else sweepUnreadable = true;
    } else if (sweep && sweep.status !== "none") {
      sweepUnreadable = true;
    }

    const candidateIds = new Set();
    for (const candidate of labelCandidates) {
      const agentId = agentIdOf(candidate);
      if (agentId) candidateIds.add(agentId);
      else sweepUnreadable = true;
    }
    const pinnedEntry = pin.agents && pin.agents[seatKey(round, currentSeat)];
    const pinnedAgentId = pinAgentId(pinnedEntry);
    if (pinnedEntry && !pinnedAgentId) sweepUnreadable = true;
    if (pinnedAgentId) candidateIds.add(pinnedAgentId);

    if (candidateIds.size === 0) {
      if (sweep && sweep.status === "none" && !sweepUnreadable) {
        seats[currentSeat] = { status: "none" };
      } else {
        seats[currentSeat] = { status: "failure", detail: "unreadable" };
        failed = true;
      }
      continue;
    }

    const stopped = [];
    const alreadyArchived = [];
    const notStopped = [];
    for (const agentId of candidateIds) {
      try {
        const res = await runPaseo(["archive", agentId, "--force", "--json"], { timeoutMs: LAUNCH_TIMEOUT_MS });
        const archiveStatus = archiveSucceeded(res);
        if (archiveStatus === "archived") stopped.push(agentId);
        else if (archiveStatus === "alreadyArchived") alreadyArchived.push(agentId);
        else notStopped.push(agentId);
      } catch {
        notStopped.push(agentId);
      }
    }

    if (notStopped.length > 0 || sweepUnreadable) {
      failed = true;
      seats[currentSeat] = {
        status: "failure",
        ...(sweepUnreadable ? { detail: "unreadable" } : {}),
        ...(stopped.length === 1 ? { stoppedAgentId: stopped[0] } : stopped.length > 1 ? { stoppedAgentIds: stopped } : {}),
        ...(alreadyArchived.length === 1
          ? { alreadyArchivedAgentId: alreadyArchived[0] }
          : alreadyArchived.length > 1
            ? { alreadyArchivedAgentIds: alreadyArchived }
            : {}),
        failedAgentIds: notStopped.filter(Boolean),
      };
    } else if (stopped.length === 0 && alreadyArchived.length === 1) {
      seats[currentSeat] = { status: "alreadyArchived", agentId: alreadyArchived[0] };
    } else if (stopped.length === 0 && alreadyArchived.length > 1) {
      seats[currentSeat] = { status: "alreadyArchived", agentIds: alreadyArchived };
    } else if (stopped.length === 1 && alreadyArchived.length === 0) {
      seats[currentSeat] = { status: "stopped", agentId: stopped[0] };
    } else if (alreadyArchived.length === 0) {
      seats[currentSeat] = { status: "stopped", agentIds: stopped };
    } else {
      seats[currentSeat] = {
        status: "stopped",
        ...(stopped.length === 1 ? { agentId: stopped[0] } : { agentIds: stopped }),
        ...(alreadyArchived.length === 1
          ? { alreadyArchivedAgentId: alreadyArchived[0] }
          : { alreadyArchivedAgentIds: alreadyArchived }),
      };
    }
  }

  return { result: failed ? "failure" : "success", judgement: Number(judgement), round: Number(round), seats };
}

// Disclosure runs last, after the terminal outcome file exists. Until then the Arbiter must stay
// blind, so nothing else in this script ever prints a provider or model.
function modeDisclose({ dir, judgement }) {
  const pin = loadOrCreatePin(dir, judgement);
  if (pin.disclosed) return { result: "failure", reason: "already_disclosed" };

  const jid = `j${String(judgement).padStart(3, "0")}`;
  const terminals = [`${jid}-verdict.md`, `${jid}-verdict-handoff.md`, `${jid}-error.md`];
  const present = terminals.filter((f) => existsSync(path.join(dir, f)));
  if (present.length === 0) return { result: "failure", reason: "no_terminal_file" };
  if (present.length > 1) return { result: "failure", reason: "multiple_terminal_files", files: present };

  const lines = ["", "## Seat disclosure", ""];
  for (const seat of SEATS) {
    const s = pin.seats[seat];
    const bits = [s.provider];
    if (s.model) bits.push(s.model);
    if (s.thinking) bits.push(`effort ${s.thinking}`);
    bits.push(`fast ${s.fast === true ? "on" : "off"}`);
    lines.push(`- ${seat.toUpperCase()}: ${bits.join(" / ")}`);
  }
  const shared = pin.seats.c1.provider === pin.seats.c2.provider;
  lines.push("", `Shared provider: ${shared ? "yes — decorrelation reduced" : "no"}`, "");
  appendFileSync(path.join(dir, present[0]), lines.join("\n"));

  pin.disclosed = true;
  savePin(dir, judgement, pin);
  return { result: "success", file: present[0] };
}

// ---------------------------------------------------------------- entry

function fail(reason, message) {
  process.stdout.write(JSON.stringify({ result: "failure", reason, message }, null, 2) + "\n");
  process.exit(1);
}

function parseArgs(argv) {
  const o = { timeout: DEFAULT_TIMEOUT };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const take = () => argv[++i];
    if (a === "--dir") o.dir = take();
    else if (a === "--judgement") o.judgement = take();
    else if (a === "--round") o.round = take();
    else if (a === "--seat") o.seat = take();
    else if (a === "--workspace") o.workspace = take();
    else if (a === "--timeout") o.timeout = take();
    else if (a === "--submissions") o.mode = "submissions";
    else if (a === "--liveness") o.mode = "liveness";
    else if (a === "--archive") o.mode = "archive";
    else if (a === "--stop-round") o.mode = "stop-round";
    else if (a === "--disclose-seats") o.mode = "disclose";
    else fail("bad_argument", `Unknown argument: ${a}`);
  }
  return o;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (!o.dir) fail("bad_argument", "--dir <judgement-directory> is required.");
  if (!o.judgement) fail("bad_argument", "--judgement N is required.");
  o.dir = path.resolve(o.dir);
  if (!existsSync(o.dir)) fail("judgement_dir_missing", o.dir);
  // The judgement directory travels both inside the member prompt and as --cwd, so an unsafe one
  // fails here with a named reason rather than as a per-seat spawn refusal later.
  if (!isPathShellSafe(o.dir)) {
    fail("judgement_dir_unsafe", `${o.dir} contains a character the command line cannot carry safely.`);
  }
  if (o.seat && !SEATS.includes(o.seat)) fail("bad_argument", `--seat must be one of ${SEATS.join(", ")}`);

  const mode = o.mode || "spawn";
  if ((mode === "spawn" || mode === "submissions" || mode === "liveness" || mode === "stop-round") && !o.round) {
    fail("bad_argument", "--round N is required for this mode.");
  }

  let out;
  if (mode === "spawn") out = await modeSpawn(o);
  else if (mode === "submissions") out = modeSubmissions(o);
  else if (mode === "liveness") out = await modeLiveness(o);
  else if (mode === "archive") out = await modeArchive(o);
  else if (mode === "stop-round") out = await modeStopRound(o);
  else out = modeDisclose(o);

  process.stdout.write(JSON.stringify(out, null, 2) + "\n");
  process.exit(out.result === "failure" ? 1 : 0);
}

main().catch((e) => fail("internal_error", String(e && e.stack ? e.stack : e)));
