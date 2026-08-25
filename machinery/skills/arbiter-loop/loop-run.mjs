#!/usr/bin/env node
// The loop driver: committee → orchestration → committee, until something ships or a brake fires.
//
//   node loop-run.mjs --problem <file> --repo <path> [--project <name>]
//                     [--max-judgements 3] [--judgement-timeout 60m] [--run-timeout 90m]
//
// It spawns two kinds of agent and reads files between them:
//
//   an ARBITER, which follows the committee skill and produces one terminal file
//   an ORCHESTRATOR, which follows the orchestration skill and produces one outcome file
//
// It makes no judgements of its own. Every decision belongs to one of those two agents; this file
// only decides when to stop, and it does that from files on disk rather than from anything an
// agent reports about itself.

import { spawn } from "node:child_process";
import { existsSync, openSync, readFileSync, writeFileSync, mkdirSync, readdirSync, appendFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const LIB = path.join(process.env.COMMITTEE_HOME || path.join(homedir(), ".committee"), "lib", "paseo-transport.mjs");
const T = await import(pathToFileURL(LIB).href);
const {
  resolvePaseo, runPaseo, assertShellSafe, assertPromptSane, isPathShellSafe,
  lastJsonObject, readAgentState, inspectAgent, sleep, parseDuration,
  makeProgressWatcher, IDLE_GRACE_MS, PERMISSION_GRACE_MS, findAgentByLabels, staggerSameProvider,
} = T;

const DEFAULT_MAX_JUDGEMENTS = 3;
const DEFAULT_JUDGEMENT_TIMEOUT = "60m";
const DEFAULT_RUN_TIMEOUT = "90m";

// ---------------------------------------------------------------- config

function loopConfig() {
  const p = path.join(process.env.COMMITTEE_HOME || path.join(homedir(), ".committee"), "loop.json");
  const fallback = {
    arbiter: { provider: "claude", model: "claude-opus-5", thinking: "high", mode: "bypassPermissions" },
    orchestrator: { provider: "claude", model: "claude-opus-5", thinking: "high", mode: "bypassPermissions" },
  };
  if (!existsSync(p)) return fallback;
  try {
    const c = JSON.parse(readFileSync(p, "utf8"));
    return { arbiter: { ...fallback.arbiter, ...(c.arbiter || {}) }, orchestrator: { ...fallback.orchestrator, ...(c.orchestrator || {}) } };
  } catch {
    return fallback;
  }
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

async function runDriver({ kind, prompt, cwd, labels, title, timeout, cfg, isDone }) {
  const args = ["run", "--provider", cfg.provider];
  if (cfg.model) args.push("--model", cfg.model);
  if (cfg.thinking) args.push("--thinking", cfg.thinking);
  if (cfg.mode) args.push("--mode", cfg.mode);
  args.push("-d", "--cwd", cwd, "--title", title);
  for (const l of labels) args.push("--label", l);
  args.push("--json", prompt);

  const sane = assertPromptSane(prompt, [cwd]);
  if (!sane.ok) return { ok: false, reason: sane.reason };
  const safe = assertShellSafe(resolvePaseo(), args);
  if (!safe.ok) return { ok: false, reason: safe.reason, detail: safe.detail };

  // Same provider, same CLI home, same state database: two of them booting together corrupts it.
  // The stage deadline starts after this courtesy wait, so the configured working time is not
  // silently consumed by a stagger intended only to protect the provider's state database.
  await staggerSameProvider(cfg.provider);
  const deadlineMs = Date.now() + parseDuration(timeout);
  const res = await runPaseo(args, { timeoutMs: 60000 });
  const parsed = lastJsonObject(res.out);
  let agentId = parsed && typeof parsed.agentId === "string" ? parsed.agentId : null;
  const launchTimedOut = res.timedOut === true || res.reason === "launch_timeout";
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
    return { ok: false, reason: "launch_timeout", detail, agentId: null };
  }
  if (!agentId && res.code !== 0) {
    return { ok: false, reason: "spawn_failed", detail: (res.err || res.out).trim().slice(0, 400) };
  }
  if (!agentId) {
    return { ok: false, reason: "agent_id_missing" };
  }
  // A stage is finished when its terminal file exists — not when a launcher says so, and not when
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
      await sleep(3000);
      return isDone() ? { ok: true, agentId } : { ok: false, reason: "idle_without_terminal_file", agentId };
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

function arbiterPrompt({ dir, n, problemFile, repo, seed }) {
  const parts = [
    "Use the committee skill and follow it exactly. You are the Arbiter.",
    `Judgement directory: ${dir}. Judgement number: ${n}.`,
    `The problem to judge is in the file ${problemFile} — read it first.`,
    `The repository under judgement is ${repo}; cite evidence in it by absolute path.`,
    "Write D1 yourself, run the rounds with the spawn script, and finish with exactly one terminal file.",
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

function orchestratorPrompt({ dir, runNo, repo, verdictFile, askedQuestions }) {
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
  if (askedQuestions.length > 0) {
    // The chain brake, delivered as data. The orchestrator enforces it; the driver only supplies
    // the list and refuses to open a judgement for a repeat.
    parts.push(
      "These questions have already been sent to the committee in this chain and must NOT be escalated again:",
      askedQuestions.map((q, i) => `(${i + 1}) ${q}`).join(" "),
      "If you reach one of them again, decide it yourself, record it in decisions.md as a repeat, and continue.",
    );
  }
  parts.push("Do not ask the user anything: nobody is watching. Decide, record the decision, and continue.");
  return parts.join(" ");
}

function escalationQuestion(dir) {
  const files = existsSync(dir)
    ? readdirSync(dir).filter((f) => /^escalation-\d+\.md$/.test(f)).sort()
    : [];
  if (files.length === 0) return null;
  const text = readFileSync(path.join(dir, files[files.length - 1]), "utf8");
  // Prefer an explicit "Question" section; fall back to the first non-empty line.
  const m = /##\s*Question\s*\n+([\s\S]*?)(\n##|\n*$)/i.exec(text);
  const raw = m ? m[1] : text;
  return raw.split("\n").map((l) => l.trim()).filter(Boolean).join(" ").slice(0, 400) || null;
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
  const child = spawn(
    process.execPath,
    [fileURLToPath(import.meta.url), ...argv.filter((a) => a !== "--detach")],
    { detached: true, stdio: ["ignore", fd, fd], windowsHide: true },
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
  if (!existsSync(o.problem)) fail("problem_missing", o.problem);
  if (!existsSync(o.repo)) fail("repo_missing", o.repo);
  for (const [name, p] of [["problem", o.problem], ["repo", o.repo]]) {
    if (!isPathShellSafe(p)) fail(`${name}_unsafe`, `${p} contains a character the command line cannot carry safely.`);
  }

  // Validate first, detach second: a bad argument should be reported to the caller that can still
  // read it, not written to a log nobody knows to open.
  const modeError = loopConfigModeError(loopConfig());
  if (modeError) fail(modeError.reason, modeError.message);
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
  const project = o.project || path.basename(o.repo);
  const cfg = loopConfig();
  const judgeRoot = path.join(documentsRoot(), "Committee", project);
  const runRoot = path.join(documentsRoot(), "Orchestration", project);
  mkdirSync(judgeRoot, { recursive: true });
  mkdirSync(runRoot, { recursive: true });

  const chainLog = path.join(judgeRoot, `chain-${new Date().toISOString().slice(0, 10)}.md`);
  if (!existsSync(chainLog)) writeFileSync(chainLog, `# Chain log — ${project}\n\n`);
  log(chainLog, `chain start: problem=${path.basename(o.problem)} repo=${o.repo}`);

  const asked = [];
  const links = [];
  let seed = null;

  // Validate only the production seam; a stubbed test must not depend on operator configuration.
  if (runStage === runDriver) {
    const modeError = loopConfigModeError(cfg);
    if (modeError) {
      return await finish(chainLog, "failed", `${modeError.reason}: ${modeError.message}`, links);
    }
  }

  for (let j = 1; j <= o.maxJudgements; j++) {
    // ---- committee
    const { dir: jdir, n: jn } = nextNumberedDir(judgeRoot, "judgement");
    log(chainLog, `judgement ${jidOf(jn)} opened at ${jdir}`);
    const jprompt = arbiterPrompt({ dir: jdir, n: jn, problemFile: o.problem, repo: o.repo, seed });
    const jres = await runStage({
      kind: "arbiter",
      prompt: jprompt,
      cwd: jdir,
      labels: [`chain=${project}`, `stage=arbiter`, `judgement=${jidOf(jn)}`],
      title: `Loop Arbiter J${String(jn).padStart(3, "0")}`,
      timeout: o.judgementTimeout,
      cfg: cfg.arbiter,
      isDone: () => committeeTerminal(jdir, jn) !== null,
    });
    const terminal = committeeTerminal(jdir, jn);
    if (!jres.ok && !terminal) {
      log(chainLog, `judgement ${jidOf(jn)} produced no terminal file (${jres.reason})`);
      return await finish(chainLog, "failed", `arbiter produced no terminal file: ${jres.reason}`, links);
    }
    if (!terminal) return await finish(chainLog, "failed", "terminal_file_missing: arbiter stage ended without a terminal file", links);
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
    const rprompt = orchestratorPrompt({
      dir: rdir,
      runNo: rn,
      repo: o.repo,
      verdictFile: terminal.path,
      askedQuestions: asked,
    });
    const rres = await runStage({
      kind: "orchestrator",
      prompt: rprompt,
      cwd: rdir,
      labels: [`chain=${project}`, `stage=orchestrator`, `run=r${String(rn).padStart(3, "0")}`],
      title: `Loop Orchestrator R${String(rn).padStart(3, "0")}`,
      timeout: o.runTimeout,
      cfg: cfg.orchestrator,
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
      return await finish(chainLog, "shipped", `run ${rn} merged its work`, links);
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
async function finish(chainLog, status, message, links) {
  log(chainLog, `chain end: ${status} — ${message}`);
  return { result: status === "failed" ? "failure" : "success", status, message, links, chainLog };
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
