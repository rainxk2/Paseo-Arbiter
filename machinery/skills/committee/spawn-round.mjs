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
//   node spawn-round.mjs --dir <judgement-dir> --judgement N --disclose-seats
//
// Output is always one JSON object on stdout.

import { existsSync, readFileSync, writeFileSync, mkdirSync, appendFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

// One shared transport for committee, orchestration, and the loop. Imported by absolute path so a
// skill installed into several provider homes still uses exactly one copy. Everything in it was
// paid for in a live failure; see the file's own comments.
const LIB = path.join(process.env.COMMITTEE_HOME || path.join(homedir(), ".committee"), "lib", "paseo-transport.mjs");
const T = await import(pathToFileURL(LIB).href);
const {
  READ_TOOLS, EDIT_TOOLS, resolvePaseo, runPaseo, assertShellSafe, assertPromptSane, isPathShellSafe,
  lastJsonObject, readAgentState, inspectAgent, sleep, startPermissionApprover, outputState, awaitCompletion, parseDuration,
  staggerSameProvider,
} = T;

const SEATS = ["c1", "c2"];
const STUB_MARKER = "<!-- committee-member evidence stub";
const DEFAULT_TIMEOUT = "45m";
// Nothing is refused any more — this is only the set considered ordinary, so anything outside it
// is recorded on the seat rather than silently allowed. See startPermissionApprover.
const ORDINARY_TOOLS = new Set([...READ_TOOLS, ...EDIT_TOOLS]);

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
      return JSON.parse(readFileSync(p, "utf8"));
    } catch (e) {
      fail("pin_unreadable", `${p}: ${e.message}`);
    }
  }
  const cfg = readSeatsConfig();
  const pin = { version: 1, judgement: Number(judgement), seats: {}, agents: {}, disclosed: false };
  for (const seat of SEATS) {
    const s = cfg[seat];
    pin.seats[seat] = {
      provider: String(s.provider).trim(),
      model: s.model ? String(s.model).trim() : null,
      thinking: s.thinking ? String(s.thinking).trim() : null,
      mode: s.mode ? String(s.mode).trim() : null,
    };
  }
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(pin, null, 2) + "\n");
  return pin;
}

function savePin(dir, judgement, pin) {
  const p = pinPath(dir, judgement);
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(pin, null, 2) + "\n");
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
    `Do not read the committee skill; it is the Arbiter's guide, not yours.`
  );
}

async function spawnSeat({ dir, judgement, round, seat, pin, workspace, timeout, deadlineMs }) {
  const cfg = pin.seats[seat];
  if (!memberSkillInstalled(cfg.provider)) {
    return { seat, status: "member_skill_missing" };
  }
  const jid = `j${String(judgement).padStart(3, "0")}`;
  const args = ["run", "--provider", cfg.provider];
  if (cfg.model) args.push("--model", cfg.model);
  if (cfg.thinking) args.push("--thinking", cfg.thinking);
  if (cfg.mode) args.push("--mode", cfg.mode);
  if (workspace) args.push("--workspace", workspace);
  args.push(
    "--cwd", dir,
    "--title", `Committee ${jid} ${seat.toUpperCase()}`,
    "--label", `judgement=${jid}`,
    "--label", `seat=${seat}`,
    "--label", `round=${round}`,
    "--wait-timeout", timeout,
    "--json",
    memberPrompt(dir, round, seat),
  );

  const safe = assertShellSafe(resolvePaseo(), args);
  if (!safe.ok) {
    // Loud and diagnosable. Delivering this silently would present as an ordinary no_evidence or
    // timeout, which points nowhere near the cause.
    return { seat, status: safe.reason, detail: safe.detail };
  }

  // Both seats may share a provider, and two of its processes booting together corrupt the state
  // database they share. The committee staggered this by hand before the runner did it.
  await staggerSameProvider(cfg.provider);
  const res = await runPaseo(args);
  const parsed = lastJsonObject(res.out);
  const agentId = parsed && typeof parsed.agentId === "string" ? parsed.agentId : null;
  if (agentId) {
    pin.agents[`${round}:${seat}`] = agentId;
  }
  if (res.code !== 0 && !agentId) {
    return { seat, status: "spawn_failed", detail: (res.err || res.out).trim().slice(0, 400) };
  }
  if (submissionState(dir, round, seat) === "submitted") return { seat, status: "submitted", agentId };

  // `paseo run` gives up the moment its agent raises a permission request and returns
  // status "permission" — the member is still alive and, once the approver clears the request,
  // carries on working. Returning here would fence a healthy member. Wait for the member itself.
  if (!agentId) return { seat, status: "no_evidence", agentId };
  const status = await awaitSeatCompletion({ dir, round, seat, agentId, deadlineMs });
  return { seat, status, agentId };
}

// Thin wrapper over the shared `awaitCompletion`, which speaks in files: it returns "complete" /
// "stub_only" / "no_output" / "timeout" and this maps those onto the seat vocabulary the Arbiter
// guide uses.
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
  return state; // stub_only | timeout
}

// ---------------------------------------------------------------- modes

async function modeSpawn(opts) {
  const { dir, judgement, round } = opts;
  const pin = loadOrCreatePin(dir, judgement);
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
    const priorId = pin.agents[`${round}:${seat}`];
    if (priorId) {
      const { status } = readAgentState(await inspectAgent(priorId));
      if (status === "running" || status === "permission") {
        seats[seat] = { status: "alreadyRunning", agentId: priorId, detail: status };
        continue;
      }
    }
    mkdirSync(path.join(dir, `round-${round}`, seat), { recursive: true });
    toLaunch.push(seat);
  }

  const control = { stop: false };
  const approver =
    toLaunch.length > 0
      ? startPermissionApprover({
          // These labels select this judgement's members and nothing else. A nested runner must not
          // share a label set, or an outer approver answers for an inner one's workers.
          labels: [`judgement=${jidOf(judgement)}`, `round=${round}`],
          notable: ORDINARY_TOOLS,
          control,
        })
      : null;
  const deadlineMs = Date.now() + parseDuration(opts.timeout);

  let results = [];
  try {
    results = await Promise.all(
      toLaunch.map((seat) =>
        spawnSeat({ ...opts, seat, pin, deadlineMs }).catch((e) => ({
          seat,
          status: "spawn_failed",
          detail: String(e.message),
        })),
      ),
    );
  } finally {
    control.stop = true;
    if (approver) await approver.done.catch(() => {});
  }
  for (const r of results) {
    const { seat, ...rest } = r;
    seats[seat] = rest;
    // A member left blocked on a write-class permission did not merely fail: it tried to do
    // something the analysis-only rule forbids. Say so rather than reporting a bare timeout.
    // The filesystem still outranks this: a seat whose evidence is sealed is finished, even if it
    // was blocked earlier in the round and someone cleared the request by hand.
    // Not a status any more: nothing is refused. A surprising tool is worth recording so the
    // Arbiter can see it, but it never stops the seat.
    if (approver && rest.agentId && approver.surprises.has(rest.agentId)) {
      seats[seat].unusualTools = [...approver.surprises.get(rest.agentId)];
    }
  }
  savePin(dir, judgement, pin);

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
    const agentId = pin.agents[`${round}:${seat}`];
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
    else if (status === "running") seats[seat] = { status: "alive" };
    else if (status === "permission") seats[seat] = { status: "stalled" };
    else if (status === "idle") seats[seat] = { status: "dead" };
    else seats[seat] = { status: "unknown" };
  }
  return { result: "success", judgement: Number(judgement), round: Number(round), seats };
}

async function modeArchive({ dir, judgement, round, seat }) {
  const pin = loadOrCreatePin(dir, judgement);
  const seats = {};
  for (const key of Object.keys(pin.agents)) {
    const [r, s] = key.split(":");
    if (round && String(round) !== r) continue;
    if (seat && seat !== s) continue;
    const res = await runPaseo(["archive", pin.agents[key], "--json"], { timeoutMs: 60000 });
    seats[key] = { status: res.code === 0 ? "archived" : "failure" };
  }
  return { result: "success", judgement: Number(judgement), seats };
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
  if ((mode === "spawn" || mode === "submissions" || mode === "liveness") && !o.round) {
    fail("bad_argument", "--round N is required for this mode.");
  }

  let out;
  if (mode === "spawn") out = await modeSpawn(o);
  else if (mode === "submissions") out = modeSubmissions(o);
  else if (mode === "liveness") out = await modeLiveness(o);
  else if (mode === "archive") out = await modeArchive(o);
  else out = modeDisclose(o);

  process.stdout.write(JSON.stringify(out, null, 2) + "\n");
  process.exit(out.result === "failure" ? 1 : 0);
}

main().catch((e) => fail("internal_error", String(e && e.stack ? e.stack : e)));
