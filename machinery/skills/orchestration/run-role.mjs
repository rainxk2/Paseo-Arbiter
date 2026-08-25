#!/usr/bin/env node
// Orchestration role runner — Paseo transport.  **Skeleton.**
//
// The Orchestrator calls this instead of running `paseo` itself.  Unlike the committee's spawn
// script this is not a blinding boundary: orchestration has no decorrelation guarantee to protect,
// so role identity is returned.  The one exception is `--independent`, where the runner refuses to
// reuse the provider that wrote the review being cross-checked.
//
//   node run-role.mjs --dir RUNDIR --run N --role finder      --task f001 --brief findings/f001.brief.md
//   node run-role.mjs --dir RUNDIR --run N --role implementer --task t001 --brief tasks/t001/brief.md [--worktree]
//   node run-role.mjs --dir RUNDIR --run N --role reviewer    --task t001 --brief tasks/t001/brief.md [--independent]
//   node run-role.mjs --dir RUNDIR --run N --role reviewer    --task t001 --status
//
// The transport half lives in `~/.committee/lib/paseo-transport.mjs`, shared with the committee and
// loop runners.  It used to be a copy, and the copy drifted within a day: the argument guard that
// judgement 002 ordered was added to the committee runner and silently missing here.

import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

// One shared transport for committee, orchestration, and the loop. Imported by absolute path so a
// skill installed into several provider homes still uses exactly one copy. This file previously
// carried its own copy, which drifted: the argument guard judgement 002 ordered was added to the
// committee runner and silently missing here.
const LIB = path.join(process.env.COMMITTEE_HOME || path.join(homedir(), ".committee"), "lib", "paseo-transport.mjs");
const T = await import(pathToFileURL(LIB).href);
const {
  READ_TOOLS, EDIT_TOOLS, resolvePaseo, runPaseo, assertShellSafe, assertPromptSane, isPathShellSafe,
  lastJsonObject, inspectAgent, startPermissionApprover, outputState, awaitCompletion, parseDuration,
  staggerSameProvider,
} = T;

const ROLES = ["finder", "implementer", "reviewer"];
const STUB_MARKER = "<!-- orchestration role stub";
const DEFAULT_TIMEOUT = "45m";

// Every role gets the edit tools, including finder and reviewer. They were read-only here at first,
// which deadlocked a live run: a reviewer had written its review and then blocked forever asking to
// create the `.done` sentinel beside it. Every role must write its own output, so denying the edit
// tools does not make a role read-only — it only makes it unable to finish.
//
// "Read-only work" for finder and reviewer is therefore a protocol constraint, stated in their
// prompt and in the role skill, exactly as analysis-only is for a committee member. It is enforced
// after the fact by the diff, not before the fact by this list.
// Nothing is refused any more — this is only the set considered ordinary, so anything outside it
// is recorded on the role's result rather than silently allowed. See startPermissionApprover.
const ORDINARY_TOOLS = new Set([...READ_TOOLS, ...EDIT_TOOLS]);

// ---------------------------------------------------------------- configuration

const committeeHome = () => process.env.COMMITTEE_HOME || path.join(homedir(), ".committee");
const rolesConfigPath = () => process.env.ORCHESTRATION_ROLES || path.join(committeeHome(), "roles.json");

function readRolesConfig() {
  const p = rolesConfigPath();
  if (!existsSync(p)) fail("roles_config_missing", `No role configuration at ${p}.`);
  let cfg;
  try {
    cfg = JSON.parse(readFileSync(p, "utf8"));
  } catch (e) {
    fail("roles_config_unreadable", `${p}: ${e.message}`);
  }
  for (const role of ROLES) {
    if (!cfg[role] || typeof cfg[role].provider !== "string" || !cfg[role].provider.trim()) {
      fail("roles_config_invalid", `Role ${role} needs a provider in ${p}.`);
    }
  }
  return cfg;
}

// ---------------------------------------------------------------- role output

// Attempt 1 keeps the plain names; a rework gets its own file rather than overwriting the one under
// review. Without this the loop cannot turn: `result.md` is sealed after the first implementation,
// and the sealed-output guard below — which exists because relaunching a sealed result once
// destroyed work — correctly refuses every rework as `alreadyComplete`. Keeping each attempt is also
// what makes the three-attempt brake checkable after the fact.
// A declaration rather than a const arrow so the test harness can lift it beside `outputPath`; it
// lifts by `function NAME`, and a helper it cannot reach is a helper the tests cannot exercise.
function attemptSuffix(attempt) {
  return attempt > 1 ? `-a${attempt}` : "";
}

function outputPath(dir, role, task, independent, attempt = 1) {
  const s = attemptSuffix(attempt);
  if (role === "finder") return path.join(dir, "findings", `${task}${s}.md`);
  if (role === "implementer") return path.join(dir, "tasks", task, `result${s}.md`);
  return path.join(dir, "tasks", task, `${independent ? "review-2" : "review-1"}${s}.md`);
}

// Completion is read from the filesystem, never from a launcher's report. The stub marker is this
// runner's, so it is bound in here rather than passed at every call site.
const stateOf = (file) => outputState(file, STUB_MARKER);

// Assembled from parts rather than one concatenation chain: a stray `+` in such a chain silently
// applied unary plus to the next string and delivered the literal text "NaN" where the output path
// should have been. The role then invented its own filename and the runner waited for a file that
// was never going to appear. assertPromptSane below is the guard against a repeat.
function rolePrompt({ role, dir, brief, out, task, worktree, repo }) {
  const parts = ["Use the orchestration-role skill and follow it exactly."];
  parts.push(`Your role: ${role}. Run directory: ${dir}. Task id: ${task}.`);

  // The finder's working directory is the run directory, which holds this run's own files and no
  // source at all. Told nothing else, it reports every file as absent — on a verification run it
  // answered "not found" for `src/slugify.js` while the file sat in the repository it was pointed
  // at, and blamed the missing checkout rather than guessing. `--repo` was accepted and checked
  // for shell safety, then never reached the prompt.
  //
  // This is the reviewer's worktree problem in a different seat, and it has the same fix: a role
  // that cannot see the code has to be told where it is. The implementer deliberately gets neither
  // path — naming a checkout it does not own is exactly what defeated worktree isolation once.
  if (role === "finder" && repo) {
    parts.push(
      `The repository to examine is at ${repo} — read it there.`,
      "Your working directory holds this run's own files and no source.",
    );
  }

  if (role === "implementer") {
    // Never name the repository path here. An agent given an absolute path into another checkout
    // follows it in preference to its own working directory, which silently defeats the worktree
    // isolation — observed once, with the main checkout edited and the worktree left clean.
    parts.push(
      "Your current working directory is your own git worktree. Work only there.",
      "Never edit a file through an absolute path into another checkout of the same repository," +
        " even one named in your brief: that would write outside your worktree and collide with" +
        " other implementers.",
    );
  }

  // A reviewer that is not told where the work is reviews the main checkout, finds no diff, and
  // rejects a correct change. That happened in a live run: the review said "the requested behavior
  // change is absent" and cited the untouched source files, while the implementation sat complete
  // in a worktree it never looked at. The path is recorded by the implementer's own dispatch, so
  // the runner supplies it rather than relying on the orchestrator to remember.
  if (role === "reviewer" && worktree) {
    parts.push(
      `The work under review is in the git worktree at ${worktree} — read the diff and the files there,`,
      "not in the repository's main checkout, which does not contain this change.",
    );
  }

  parts.push(`Read your brief at ${brief} and write your result to ${out}, then its .done sentinel.`);
  parts.push(
    role === "implementer"
      ? "You may edit code in your worktree. Do not edit anything under the run directory except your own result file." +
        " Commit your change on your worktree's branch before writing that result file, and name the commit in it:" +
        " the Orchestrator merges the branch and never edits a file, so an uncommitted change is one it cannot take."
      : "This is read-only work: do not edit the repository or any working file.",
  );
  parts.push("Do not read the orchestration skill; it is the Orchestrator's guide, not yours.");
  return parts.join(" ");
}


// ---------------------------------------------------------------- modes

async function modeRun(o) {
  const cfg = readRolesConfig();
  const roleCfg = cfg[o.role];
  const out = outputPath(o.dir, o.role, o.task, o.independent, o.attempt);

  if (stateOf(out) === "complete") {
    // A sealed result is finished, whatever any launcher said. Relaunching one has destroyed work.
    return { result: "success", role: o.role, task: o.task, status: "alreadyComplete", output: out };
  }

  let provider = roleCfg.provider;
  let model = roleCfg.model || null;
  let mode = roleCfg.mode || null;
  let thinking = roleCfg.thinking || null;
  if (o.independent) {
    const first = readFirstReviewProvider(o.dir, o.task, o.attempt);
    const alt = cfg.reviewer.independentProvider || cfg.finder.provider;
    if (first && provider === first) {
      if (!alt || alt === first) {
        return { result: "failure", reason: "no_independent_provider", role: o.role, task: o.task };
      }
      provider = alt;
      model = cfg.reviewer.independentModel || null;
      // Permission modes are provider-specific: claude has acceptEdits, codex has auto-review, and
      // carrying one across the swap fails the spawn outright. Take the configured independent
      // mode, or fall back to the mode that provider already uses elsewhere, or let it default.
      mode = cfg.reviewer.independentMode || (cfg[roleForProvider(cfg, alt)] || {}).mode || null;
      thinking = cfg.reviewer.independentThinking || roleCfg.thinking || null;
    }
  }

  mkdirSync(path.dirname(out), { recursive: true });
  const brief = path.resolve(o.dir, o.brief);
  if (!existsSync(brief)) return { result: "failure", reason: "brief_missing", brief };

  // The implementer edits the repository, so it works inside it — a worktree cannot be created
  // from the run directory, which is not a git repository. Finder and reviewer stay in the run
  // directory and reach the repository through absolute paths, the way committee members do.
  const cwd = o.role === "implementer" && o.repo ? path.resolve(o.repo) : o.dir;
  if (o.role === "implementer" && !o.repo) {
    return { result: "failure", reason: "repo_required", role: o.role, task: o.task };
  }

  const runLabel = `r${String(o.run).padStart(3, "0")}`;
  const args = ["run", "--provider", provider];
  if (model) args.push("--model", model);
  if (thinking) args.push("--thinking", thinking);
  if (mode) args.push("--mode", mode);
  if (o.worktree) args.push("--new-workspace", "worktree");
  args.push(
    "--cwd", cwd,
    "--title", `Orchestration ${runLabel} ${o.role} ${o.task}`,
    "--label", `run=${runLabel}`,
    "--label", `role=${o.role}`,
    "--label", `task=${o.task}`,
    "--wait-timeout", o.timeout,
    "--json",
    "",
  );
  const worktree = o.role === "reviewer" ? readWorktree(o.dir, o.task) : null;
  const repoPath = o.role === "finder" && o.repo ? path.resolve(o.repo) : null;
  const prompt = rolePrompt({ role: o.role, dir: o.dir, brief, out, task: o.task, worktree, repo: repoPath });
  // The repository path is required text for a finder: a prompt that lost it sends the role looking
  // in a directory with no source, which reads as "the code is missing" rather than as a bug here.
  const sane = assertPromptSane(prompt, [out, brief, ...(repoPath ? [repoPath] : [])]);
  if (!sane.ok) return { result: "failure", reason: sane.reason, role: o.role, task: o.task, prompt };
  args[args.length - 1] = prompt;

  // Judgement 002's verdict applies here too: guard the whole argument vector, not the prompt
  // alone. This runner had no guard at all until the transport was shared — the exact drift that
  // made sharing it worth doing.
  const safe = assertShellSafe(resolvePaseo(), args);
  if (!safe.ok) {
    return { result: "failure", reason: safe.reason, role: o.role, task: o.task, detail: safe.detail };
  }

  const control = { stop: false };
  const approver = startPermissionApprover({
    // These labels select this dispatch's role and nothing else. A nested runner must not share a
    // label set: the committee's members carry judgement/seat/round, which do not collide with
    // these, so an orchestration approver never answers for a committee member.
    labels: [`run=${runLabel}`, `task=${o.task}`, `role=${o.role}`],
    notable: ORDINARY_TOOLS,
    control,
  });
  const deadlineMs = Date.now() + parseDuration(o.timeout);

  let res;
  let agentId = null;
  try {
    // Same provider, same CLI home, same state database: two of them booting together corrupts it.
    await staggerSameProvider(provider);
    res = await runPaseo(args);
    const parsed = lastJsonObject(res.out);
    agentId = parsed && typeof parsed.agentId === "string" ? parsed.agentId : null;
    if (res.code !== 0 && !agentId) {
      return {
        result: "failure",
        reason: "spawn_failed",
        role: o.role,
        task: o.task,
        detail: (res.err || res.out).trim().slice(0, 400),
      };
    }
    // Paseo chooses the worktree path itself, so the agent is the only place it is knowable.
    // Recorded as soon as the agent exists, before waiting: a later review needs it even if this
    // implementer goes on to fail.
    if (agentId && o.role === "implementer" && o.worktree) {
      await recordWorktree(o.dir, o.task, agentId).catch(() => {});
    }
    // `paseo run` returns the moment its agent raises a permission request. The role is still
    // alive; wait for the role itself rather than fencing a healthy one.
    if (stateOf(out) !== "complete" && agentId) {
      // Progress is watched across the whole run directory, not just this role's own folder: a
      // role can be legitimately idle while a background command it started is still running.
      await awaitCompletion({ file: out, stubMarker: STUB_MARKER, agentId, deadlineMs, progressDir: o.dir });
    }
  } finally {
    control.stop = true;
    await approver.done.catch(() => {});
  }

  let status =
    stateOf(out) === "complete" ? "complete" : stateOf(out) === "stub" ? "stub_only" : "no_output";
  const unusual = agentId && approver.surprises.has(agentId) ? [...approver.surprises.get(agentId)] : null;
  const blockerFile = path.join(o.dir, "tasks", o.task, "blocker.md");
  const blocked = o.role === "implementer" && existsSync(blockerFile);

  return {
    result: status === "complete" ? "success" : "failure",
    role: o.role,
    task: o.task,
    status,
    output: out,
    agentId,
    provider,
    ...(blocked ? { blocker: blockerFile } : {}),
    ...(unusual ? { unusualTools: unusual } : {}),
  };
}

// Which configured role already runs on this provider, so its provider-specific settings can be
// borrowed for a cross-review rather than reinvented.
function roleForProvider(cfg, provider) {
  return ROLES.find((r) => cfg[r] && cfg[r].provider === provider) || "finder";
}

// The implementer's real working directory, taken from the agent rather than guessed: Paseo picks
// the worktree path itself, so this is the only place it is known.
function worktreeMarkerPath(dir, task) {
  return path.join(dir, "tasks", task, ".worktree");
}

function readWorktree(dir, task) {
  const p = worktreeMarkerPath(dir, task);
  return existsSync(p) ? readFileSync(p, "utf8").trim() : null;
}

async function recordWorktree(dir, task, agentId) {
  const parsed = lastJsonObject(await inspectAgent(agentId));
  const cwd = parsed && (parsed.Cwd || parsed.cwd);
  if (!cwd) return;
  mkdirSync(path.dirname(worktreeMarkerPath(dir, task)), { recursive: true });
  writeFileSync(worktreeMarkerPath(dir, task), String(cwd) + "\n");
}

// Keyed by attempt: a rework's cross-review must avoid the provider that reviewed *that* rework, not
// the one that reviewed the original. One marker shared across attempts would let attempt 2's
// cross-review reuse the very provider it exists to check, which is the failure this marker was
// added to prevent in the first place.
function reviewProviderMarker(dir, task, attempt) {
  return path.join(dir, "tasks", task, `.review-1-provider${attemptSuffix(attempt)}`);
}

function readFirstReviewProvider(dir, task, attempt) {
  const marker = reviewProviderMarker(dir, task, attempt);
  return existsSync(marker) ? readFileSync(marker, "utf8").trim() : null;
}

function modeStatus(o) {
  const roles = {};
  for (const role of ROLES) {
    const out = outputPath(o.dir, role, o.task, false, o.attempt);
    roles[role] = { status: stateOf(out), output: out };
  }
  const alt = outputPath(o.dir, "reviewer", o.task, true, o.attempt);
  if (existsSync(alt)) roles["reviewer-independent"] = { status: stateOf(alt), output: alt };
  return { result: "success", task: o.task, roles };
}

// ---------------------------------------------------------------- entry

function fail(reason, message) {
  process.stdout.write(JSON.stringify({ result: "failure", reason, message }, null, 2) + "\n");
  process.exit(1);
}

function parseArgs(argv) {
  const o = { timeout: DEFAULT_TIMEOUT, attempt: 1 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const take = () => argv[++i];
    if (a === "--dir") o.dir = take();
    else if (a === "--run") o.run = take();
    else if (a === "--role") o.role = take();
    else if (a === "--task") o.task = take();
    else if (a === "--brief") o.brief = take();
    else if (a === "--repo") o.repo = take();
    else if (a === "--timeout") o.timeout = take();
    else if (a === "--worktree") o.worktree = true;
    else if (a === "--independent") o.independent = true;
    else if (a === "--attempt") o.attempt = Number(take());
    else if (a === "--status") o.mode = "status";
    else fail("bad_argument", `Unknown argument: ${a}`);
  }
  return o;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (!o.dir) fail("bad_argument", "--dir RUNDIR is required.");
  o.dir = path.resolve(o.dir);
  if (!existsSync(o.dir)) fail("run_dir_missing", o.dir);
  // The run directory travels inside every role prompt and as --cwd, so an unsafe one fails here
  // with a named reason rather than as a per-role spawn refusal later.
  if (!isPathShellSafe(o.dir)) {
    fail("run_dir_unsafe", `${o.dir} contains a character the command line cannot carry safely.`);
  }
  if (o.repo && !isPathShellSafe(path.resolve(o.repo))) {
    fail("repo_unsafe", `${o.repo} contains a character the command line cannot carry safely.`);
  }
  if (!Number.isInteger(o.attempt) || o.attempt < 1) {
    fail("bad_argument", `--attempt must be a positive integer, got ${JSON.stringify(o.attempt)}.`);
  }
  if (!o.task) fail("bad_argument", "--task is required.");

  if (o.mode === "status") {
    process.stdout.write(JSON.stringify(modeStatus(o), null, 2) + "\n");
    return;
  }
  if (!o.run) fail("bad_argument", "--run N is required.");
  if (!ROLES.includes(o.role)) fail("bad_argument", `--role must be one of ${ROLES.join(", ")}`);
  if (!o.brief) fail("bad_argument", "--brief <path relative to RUNDIR> is required.");

  const out = await modeRun(o);
  // Record which provider wrote review-1 so --independent can refuse to reuse it.
  //
  // Keyed on the file being sealed, not on the reported result. A live run reported a reviewer as
  // failed after it had in fact written its review, which suppressed this marker — and without the
  // marker the cross-review would have silently reused the same provider it was meant to check,
  // voiding the independence guarantee. The filesystem is the authority here as everywhere else.
  if (o.role === "reviewer" && !o.independent && out.provider) {
    const reviewFile = outputPath(o.dir, "reviewer", o.task, false, o.attempt);
    if (stateOf(reviewFile) === "complete") {
      writeFileSync(reviewProviderMarker(o.dir, o.task, o.attempt), out.provider + "\n");
    }
  }
  process.stdout.write(JSON.stringify(out, null, 2) + "\n");
  process.exit(out.result === "failure" ? 1 : 0);
}

main().catch((e) => fail("internal_error", String(e && e.stack ? e.stack : e)));
