// Unit tests for the pure logic inside the three runners — the parts that decide what a worker is
// told and how its result is read, without spawning anything.
//
// These functions are not exported (the runners are CLI entry points), so each is lifted out of the
// source by name and evaluated. That is deliberate: it tests the shipped text rather than a copy,
// so a change to the runner is a change to what is tested here.

import { copyFileSync, readFileSync, readdirSync, writeFileSync, mkdirSync, rmSync, existsSync, appendFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import os from "node:os";
import { IS_REPOSITORY_LAYOUT, REPO_MARKER, TEST_ROOTS, pathToFileURL } from "./test-roots.mjs";

const SKILLS = TEST_ROOTS.skills;
const src = (p) => readFileSync(path.join(SKILLS, p), "utf8");
const TRANSPORT = await import(pathToFileURL(TEST_ROOTS.transport).href);
const DRIVER = await import(pathToFileURL(TEST_ROOTS.driver).href);

let failures = 0;
let checks = 0;
function check(ok, label, detail = "") {
  checks++;
  if (!ok) failures++;
  console.log(`${ok ? "OK  " : "FAIL"}  ${label}${detail ? `  — ${detail}` : ""}`);
}
const eq = (got, want, label) =>
  check(got === want, label, got === want ? "" : `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
const section = (s) => console.log(`\n— ${s}`);

// Lifts one function out of a source file by walking its braces.
//
// The body's opening brace is found after the parameter list closes, not as the first `{` in the
// declaration: a destructured parameter — `function f({ a, b })` — opens a brace of its own, and
// walking from there ends the function at the parameter list.
function lift(text, name) {
  const start = text.search(new RegExp(`(async\\s+)?function ${name}\\s*\\(`));
  if (start < 0) throw new Error(`not found: ${name}`);

  let i = text.indexOf("(", start);
  let parens = 0;
  for (; i < text.length; i++) {
    if (text[i] === "(") parens++;
    else if (text[i] === ")" && --parens === 0) break;
  }
  const open = text.indexOf("{", i);
  if (open < 0) throw new Error(`no body: ${name}`);

  let depth = 0;
  for (let j = open; j < text.length; j++) {
    if (text[j] === "{") depth++;
    else if (text[j] === "}" && --depth === 0) return text.slice(start, j + 1);
  }
  throw new Error(`unbalanced: ${name}`);
}

// Lifts one BLOCK out of a source file: the text matched by `head` through the brace it opens.
//
// `lift` needs a named function, and some of what has to be tested is not one — a guard inside a
// 400-line CLI body cannot be lifted by name and cannot be driven by driving its enclosing function.
// Executing the block itself is weaker than driving the runner (the block runs outside its own
// scope, on stubs) but it is the shipped text, and it answers the question a structural regex
// cannot: does the code DO anything with the answer it just asked for.
function liftBlock(text, head) {
  const m = head.exec(text);
  if (!m) throw new Error(`block not found: ${head}`);
  const open = text.indexOf("{", m.index);
  if (open < 0 || open >= m.index + m[0].length) throw new Error(`block head opens no brace: ${head}`);
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) return text.slice(m.index, i + 1);
  }
  throw new Error(`unbalanced block: ${head}`);
}

// ---------------------------------------------------------------- committee: member prompt

section("committee — the member prompt is the contract with a seat");
{
  const s = src("committee/spawn-round.mjs");
  const memberPrompt = new Function(`${lift(s, "memberPrompt")}; return memberPrompt;`)();
  const p1 = memberPrompt("D:\\j\\judgement-001", 2, "c1");
  const p2 = memberPrompt("D:\\j\\judgement-001", 2, "c2");

  check(!/[\r\n]/.test(p1), "single line — a newline would terminate the command line");
  check(p1.includes("committee-member skill"), "names the installed skill rather than pasting a protocol");
  check(p1.includes("round-2/c1/evidence2-c1.md"), "names the seat's exact output path");
  check(p1.includes("round-2/document-2.md"), "names the round document to read");
  check(/analysis only/i.test(p1), "states the analysis-only rule");
  check(/Do not read the committee skill/i.test(p1), "keeps the Arbiter's guide away from the member");
  check(/paseo daemon stop/.test(p1), "member prompt carries the daemon safety rule");

  // The one invariant everything else serves: both seats get the same bytes but their own id.
  eq(p1.split("c1").join("SEAT"), p2.split("c2").join("SEAT"), "both seats receive byte-identical input apart from the seat id");
  check(!/claude|codex|sonnet|luna|gpt|opus/i.test(p1), "carries no provider or model — blinding holds");
}

// ---------------------------------------------------------------- committee: submission state

section("committee — a seat counts as submitted only when its evidence is sealed");
{
  const s = src("committee/spawn-round.mjs");
  const body = `${lift(s, "evidencePath")}; ${lift(s, "submissionState")}; return { evidencePath, submissionState };`;
  const { submissionState } = new Function("existsSync", "readFileSync", "path", "STUB_MARKER", body)(
    existsSync,
    readFileSync,
    path,
    "<!-- committee-member evidence stub",
  );

  const dir = path.join(os.tmpdir(), "runner-test-committee");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(path.join(dir, "round-1", "c1"), { recursive: true });
  const f = path.join(dir, "round-1", "c1", "evidence1-c1.md");

  eq(submissionState(dir, 1, "c1"), "missing", "no file");
  writeFileSync(f, "<!-- committee-member evidence stub: replace before completion -->");
  eq(submissionState(dir, 1, "c1"), "stub", "the stub is not evidence");
  writeFileSync(f, "# Evidence\n\nReal analysis.\n");
  eq(submissionState(dir, 1, "c1"), "stub", "evidence without its sentinel is not sealed");
  writeFileSync(`${f}.done`, "");
  eq(submissionState(dir, 1, "c1"), "submitted", "evidence plus sentinel is submitted");
  rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- orchestration: role prompt

section("orchestration — each role is told where its work is");
{
  const s = src("orchestration/run-role.mjs");
  const rolePrompt = new Function(`${lift(s, "rolePrompt")}; return rolePrompt;`)();
  const base = { dir: "D:\\run-001", brief: "D:\\run-001\\b.md", out: "D:\\run-001\\o.md", task: "t001" };

  const impl = rolePrompt({ ...base, role: "implementer" });
  check(/your own git worktree/i.test(impl), "the implementer is pinned to its worktree");
  check(/absolute path into another checkout/i.test(impl), "and warned off absolute paths into another checkout");
  check(!/C:\\\\Users.*repo/i.test(impl), "no repository path is named, which is what defeated isolation once");

  // The bug this guards: a reviewer told nothing reviews the main checkout, finds no diff, and
  // rejects a correct change.
  const revNo = rolePrompt({ ...base, role: "reviewer" });
  const revYes = rolePrompt({ ...base, role: "reviewer", worktree: "C:\\wt\\lively-otter" });
  check(!/worktree at/.test(revNo), "with no recorded worktree the sentence is omitted, not left blank");
  check(revYes.includes("C:\\wt\\lively-otter"), "with one, the reviewer is told exactly where to look");
  check(/not in the repository's main checkout/i.test(revYes), "and told where not to look");

  for (const role of ["finder", "implementer", "reviewer"]) {
    const p = rolePrompt({ ...base, role });
    check(!/[\r\n]/.test(p), `${role}: single line`);
    check(p.includes(base.out) && p.includes(base.brief), `${role}: names both its brief and its output path`);
    check(/\.done sentinel/.test(p), `${role}: told to seal its output`);
  }
  check(/read-only work/i.test(rolePrompt({ ...base, role: "finder" })), "the finder is told its work is read-only");
  check(/paseo daemon stop/.test(impl), "role prompt carries the daemon safety rule");

  // The bug this guards, found on a verification run: the finder's cwd is the run directory, which
  // holds no source. Told nothing else it reported every requested file as absent — including one
  // that existed — and named the missing checkout as the reason. `--repo` was parsed and safety-
  // checked, then dropped before the prompt. Same shape as the reviewer's worktree bug above.
  const findNo = rolePrompt({ ...base, role: "finder" });
  const findYes = rolePrompt({ ...base, role: "finder", repo: "C:\\src\\orchcheck" });
  check(!/repository to examine/.test(findNo), "with no repo the sentence is omitted, not left blank");
  check(findYes.includes("C:\\src\\orchcheck"), "with one, the finder is told where the repository is");
  check(/no source/i.test(findYes), "and told its own directory does not hold the code");

  // Naming a checkout to the implementer is what defeated worktree isolation, so the repo argument
  // must not leak into that prompt even when it is supplied.
  const implRepo = rolePrompt({ ...base, role: "implementer", repo: "C:\\src\\orchcheck" });
  check(!implRepo.includes("C:\\src\\orchcheck"), "the implementer is still never told a repository path");

  // The orchestrator merges a branch and never edits a file, so work left uncommitted in the
  // worktree is work the merge cannot take: the branch still points at the commit it started from.
  // Observed on a verification run — a correct, tested change sat unstaged and the branch was
  // unmoved. Neither the skill nor the prompt had ever asked for a commit.
  check(/commit your change/i.test(impl), "the implementer is told to commit before finishing");

  // The whole prompt travels as one command-line argument, and the runner has no other way to send
  // it: `paseo run` takes the prompt positionally, with no file or stdin option. A real dispatch
  // refused at 2056 characters after one rule was added, and the orchestrator had to invent a
  // short-path directory alias mid-run to get back under. (That refusal was against the old
  // 2000-character transport ceiling; the ceiling is 6000 now, but this budget is deliberately
  // independent of it and does not move when it does.) Budget the prompt against realistic
  // paths so the next addition fails here, where it is cheap, instead of at launch, where it is
  // not. Raising this number is a decision, not a fix — the room it buys is not free.
  const PROMPT_BUDGET = 1200;
  const LONG_RUN = String.raw`C:\Users\Someone\Documents\Orchestration\Arbiter\run-014`;
  const longBase = {
    dir: LONG_RUN,
    brief: LONG_RUN + String.raw`\tasks\t007\rework-2.md`,
    out: LONG_RUN + String.raw`\tasks\t007\result-a3.md`,
    task: "t007",
  };
  for (const role of ["finder", "implementer", "reviewer"]) {
    const p = rolePrompt({
      ...longBase,
      role,
      worktree: role === "reviewer" ? String.raw`C:\Users\Someone\.paseo\worktrees\wt31k718\r014-t007` : null,
      repo: role === "finder" ? String.raw`C:\Users\Someone\Documents\Arbiter` : null,
    });
    check(p.length <= PROMPT_BUDGET, `${role}: prompt fits its command-line budget (${p.length}/${PROMPT_BUDGET})`);
  }

  check(!/commit your change/i.test(rolePrompt({ ...base, role: "reviewer" })), "read-only roles are not");
}

// ---------------------------------------------------------------- orchestration: launch marker paths and liveness

section("orchestration - launch markers and ambiguous liveness");
{
  const s = src("orchestration/run-role.mjs");
  const markerSource = [lift(s, "attemptSuffix"), lift(s, "agentMarkerPath")].join("\n");
  const agentMarkerPath = new Function("path", `${markerSource}; return agentMarkerPath;`)(path);
  const d = "D:\\run";
  const markers = [
    ["reviewer", false, 1, "reviewer-1"],
    ["reviewer", false, 2, "reviewer-1-a2"],
    ["reviewer", true, 1, "reviewer-2"],
    ["reviewer", true, 2, "reviewer-2-a2"],
    ["implementer", false, 1, "implementer"],
    ["implementer", false, 2, "implementer-a2"],
    ["finder", false, 1, "finder"],
  ];
  for (const [role, independent, attempt, suffix] of markers) {
    eq(
      agentMarkerPath(d, "t001", role, independent, attempt),
      path.join(d, "tasks", "t001", `.agent-${suffix}`),
      `${role}${independent ? "-2" : role === "reviewer" ? "-1" : ""} attempt ${attempt}: marker path`,
    );
  }
  const paths = markers.map(([role, independent, attempt]) => agentMarkerPath(d, "t001", role, independent, attempt));
  eq(new Set(paths).size, 7, "the marker matrix has seven distinct paths");

  const livenessSource = [
    s.slice(s.indexOf("const REPLACEABLE_AGENT_STATUSES"), s.indexOf("async function inspectLiveness")),
    lift(s, "agentIsAlive"),
    lift(s, "ambiguousLivenessRefusal"),
  ].join("\n");
  const { agentIsAlive, ambiguousLivenessRefusal } = new Function(`${livenessSource}; return { agentIsAlive, ambiguousLivenessRefusal };`)();
  const same = (got, want, label) => check(JSON.stringify(got) === JSON.stringify(want), label, JSON.stringify(got));
  eq(agentIsAlive("running"), true, "running occupies a generation");
  eq(agentIsAlive("permission"), true, "permission occupies a generation");
  eq(agentIsAlive("idle"), false, "idle is replaceable");
  eq(agentIsAlive("closed"), false, "closed is replaceable");
  eq(agentIsAlive("complete"), false, "complete is replaceable");
  eq(agentIsAlive("completed"), false, "completed is replaceable");
  eq(agentIsAlive("archived"), false, "archived is replaceable");
  eq(agentIsAlive("unknown"), true, "unknown occupies a generation");
  eq(agentIsAlive("mystery"), true, "an unrecognized status occupies a generation");
  eq(agentIsAlive(" RUNNING "), true, "padded/uppercase running is normalized");

  same(
    ambiguousLivenessRefusal([
      { agentId: "idle-a", status: "idle" },
      { agentId: "complete-b", status: "complete" },
    ]),
    null,
    "all replaceable candidates proceed",
  );
  same(
    ambiguousLivenessRefusal([
      { agentId: "running-a", status: "running" },
      { agentId: "idle-b", status: "idle" },
    ]),
    { agentId: "running-a", detail: "running" },
    "one live candidate refuses with its id and status",
  );
  same(
    ambiguousLivenessRefusal([
      { agentId: "running-a", status: "running" },
      { agentId: "permission-b", status: "permission" },
    ]),
    { detail: "ambiguous" },
    "two live candidates refuse as ambiguous",
  );
  same(
    ambiguousLivenessRefusal([
      { agentId: "unreadable-a", status: null, error: "unreadable" },
      { agentId: "idle-b", status: "idle" },
    ]),
    { agentId: "unreadable-a", detail: "unreadable", error: "unreadable" },
    "an unreadable candidate counts as live",
  );
  same(
    ambiguousLivenessRefusal([
      { agentId: "unknown-a", status: "mystery" },
      { agentId: "idle-b", status: "idle" },
    ]),
    { agentId: "unknown-a", detail: "mystery" },
    "an unrecognized candidate counts as live and is named",
  );

  const sweepSource = [
    s.slice(s.indexOf("const REPLACEABLE_AGENT_STATUSES"), s.indexOf("async function inspectLiveness")),
    lift(s, "agentIdOf"),
    lift(s, "agentIsAlive"),
    lift(s, "ambiguousLivenessRefusal"),
    lift(s, "sweepDispatchLabels"),
  ].join("\n");
  let matches;
  const states = new Map();
  const findAgentByLabels = async () => matches;
  const inspectLiveness = async (agentId) => states.get(agentId) || { status: null, error: "unreadable" };
  const sweepDispatchLabels = new Function(
    "findAgentByLabels",
    "inspectLiveness",
    `${sweepSource}; return sweepDispatchLabels;`,
  )(findAgentByLabels, inspectLiveness);
  const runSweep = async (agents, inspectedStates) => {
    matches = { status: "ambiguous", agents };
    states.clear();
    for (const [agentId, state] of Object.entries(inspectedStates)) states.set(agentId, state);
    return sweepDispatchLabels(["project=probe"]);
  };
  same(
    await runSweep(
      [{ agentId: "idle-a" }, { agentId: "complete-b" }],
      { "idle-a": { status: "idle" }, "complete-b": { status: "complete" } },
    ),
    null,
    "real sweep proceeds when both ambiguous candidates are replaceable",
  );
  same(
    await runSweep(
      [{ agentId: "running-a" }, { agentId: "idle-b" }],
      { "running-a": { status: "running" }, "idle-b": { status: "idle" } },
    ),
    { agentId: "running-a", detail: "running" },
    "real sweep refuses one live ambiguous candidate by id",
  );
  same(
    await runSweep(
      [{ agentId: "running-a" }, { agentId: "permission-b" }],
      { "running-a": { status: "running" }, "permission-b": { status: "permission" } },
    ),
    { detail: "ambiguous" },
    "real sweep refuses two live ambiguous candidates",
  );
  same(
    await runSweep(
      [{ agentId: "unreadable-a" }, { agentId: "idle-b" }],
      { "unreadable-a": { status: null, error: "unreadable" }, "idle-b": { status: "idle" } },
    ),
    { agentId: "unreadable-a", detail: "unreadable", error: "unreadable" },
    "real sweep fails closed for one unreadable ambiguous candidate",
  );
}

// ---------------------------------------------------------------- cross-runner: scoped committee guards and archive outcomes

section("committee — scoped labels, five dead generations, and truthful stop outcomes");
{
  const s = src("committee/spawn-round.mjs");
  const same = (got, want, label) => check(JSON.stringify(got) === JSON.stringify(want), label, JSON.stringify(got));

  const seatLabels = new Function(`const path = arguments[0]; ${lift(s, "seatLabels")}; return seatLabels;`)(path);
  same(
    seatLabels("C:\\repo\\judgement-001", "j001", 2, "c1"),
    ["repo=repo", "judgement=j001", "round=2", "seat=c1"],
    "committee recovery labels include repository scope",
  );

  const livenessSource = [
    s.slice(s.indexOf("const REPLACEABLE_AGENT_STATUSES"), s.indexOf("async function inspectedAgentStatus")),
    lift(s, "isLiveAgentStatus"),
    lift(s, "livenessStatus"),
  ].join("\n");
  const { isLiveAgentStatus, livenessStatus } = new Function(
    `${livenessSource}; return { isLiveAgentStatus, livenessStatus };`,
  )();
  eq(isLiveAgentStatus("running"), true, "committee running status occupies a generation");
  eq(isLiveAgentStatus("idle"), false, "committee idle status is replaceable");
  eq(isLiveAgentStatus(" COMPLETED "), false, "committee terminal status normalization is preserved");
  eq(isLiveAgentStatus("future-status"), true, "committee unknown status occupies a generation");
  same(
    Object.fromEntries(
      ["idle", "closed", "complete", "completed", "archived", "running", "permission", "future-status"].map((status) => [
        status,
        livenessStatus(status),
      ]),
    ),
    {
      idle: "dead",
      closed: "dead",
      complete: "dead",
      completed: "dead",
      archived: "dead",
      running: "alive",
      permission: "stalled",
      "future-status": "unknown",
    },
    "committee liveness maps replaceable statuses to dead and unknown statuses to unknown",
  );

  const archiveSucceeded = new Function(
    `${lift(s, "launchTimedOut")}; ${lift(s, "archiveSucceeded")}; return archiveSucceeded;`,
  )();
  eq(archiveSucceeded({ code: 0 }), "archived", "archive success is distinct from already archived");
  eq(
    archiveSucceeded({ code: 1, err: "AGENT_ALREADY_ARCHIVED" }),
    "alreadyArchived",
    "already archived is a truthful archive outcome",
  );
  eq(
    archiveSucceeded({ code: 0, out: "AGENT_ALREADY_ARCHIVED" }),
    "alreadyArchived",
    "already archived remains distinct even on a zero exit code",
  );
  eq(archiveSucceeded({ code: 1, err: "permission denied" }), false, "a failed archive remains a failure");

  const stopSource = [
    'const SEATS = ["c1", "c2"];',
    "const LAUNCH_TIMEOUT_MS = 60000;",
    lift(s, "jidOf"),
    lift(s, "seatKey"),
    lift(s, "seatLabels"),
    lift(s, "agentIdOf"),
    lift(s, "pinAgentId"),
    lift(s, "launchTimedOut"),
    lift(s, "archiveSucceeded"),
    lift(s, "modeStopRound"),
  ].join("\n");
  const modeStopRound = new Function(
    "existsSync",
    "pinPath",
    "loadOrCreatePin",
    "findAgentByLabels",
    "runPaseo",
    "path",
    `${stopSource}; return modeStopRound;`,
  )(
    () => false,
    () => "unused",
    () => ({ agents: {} }),
    async () => ({ status: "found", agent: { id: "ag-old" } }),
    async () => ({ code: 1, err: "AGENT_ALREADY_ARCHIVED" }),
    path,
  );
  same(
    await modeStopRound({ dir: "C:\\repo\\judgement-001", judgement: 1, round: 1, seat: "c1" }),
    {
      result: "success",
      judgement: 1,
      round: 1,
      seats: { c1: { status: "alreadyArchived", agentId: "ag-old" } },
    },
    "stop-round reports alreadyArchived separately from stopped",
  );

  const candidates = [];
  let labelsSeen = [];
  let sweepMode = "latest";
  const findAgentByLabels = async (labels) => {
    labelsSeen = labels;
    if (sweepMode === "ambiguous") {
      return {
        status: "ambiguous",
        agents: [
          { id: "ag-terminal", status: "idle" },
          { id: "ag-live", status: "future-status" },
        ],
      };
    }
    if (sweepMode === "ambiguous-two") {
      return {
        status: "ambiguous",
        agents: [
          { id: "ag-live-a", status: "running" },
          { id: "ag-live-b", status: "future-status" },
        ],
      };
    }
    if (candidates.length === 0) return { status: "none" };
    return { status: "found", agent: candidates[candidates.length - 1] };
  };
  const guardSource = [
    lift(s, "jidOf"),
    lift(s, "seatKey"),
    lift(s, "agentIdOf"),
    lift(s, "pinAgentId"),
    lift(s, "agentStatusOf"),
    s.slice(s.indexOf("const REPLACEABLE_AGENT_STATUSES"), s.indexOf("async function inspectedAgentStatus")),
    lift(s, "inspectedAgentStatus"),
    lift(s, "seatLabels"),
    lift(s, "guardSeat"),
  ].join("\n");
  const guardSeat = new Function(
    "path",
    "findAgentByLabels",
    "readAgentState",
    "inspectAgent",
    "savePin",
    "RESERVATION_TTL_MS",
    `${guardSource}; return guardSeat;`,
  )(
    path,
    findAgentByLabels,
    () => ({}),
    async () => ({}),
    () => {},
    75000,
  );
  const pin = { agents: {}, reservations: {} };
  for (let generation = 1; generation <= 5; generation++) {
    same(
      await guardSeat({ dir: "C:\\repo\\judgement-001", judgement: 1, round: 1, seat: "c1", pin }),
      null,
      `committee generation ${generation} proceeds after a dead prior generation`,
    );
    candidates.push({ id: `ag-dead-${generation}`, status: "idle" });
  }
  check(
    labelsSeen.includes("repo=repo") &&
      labelsSeen.includes("judgement=j001") &&
      labelsSeen.includes("round=1") &&
      labelsSeen.includes("seat=c1"),
    "committee guard keeps the same repository-scoped seat labels across generations",
  );
  candidates[candidates.length - 1].status = "running";
  same(
    await guardSeat({ dir: "C:\\repo\\judgement-001", judgement: 1, round: 1, seat: "c1", pin }),
    { status: "alreadyRunning", agentId: "ag-dead-5", detail: "running" },
    "committee guard refuses a running candidate and names its id",
  );
  candidates[candidates.length - 1].status = "future-status";
  same(
    await guardSeat({ dir: "C:\\repo\\judgement-001", judgement: 1, round: 1, seat: "c1", pin }),
    { status: "alreadyRunning", agentId: "ag-dead-5", detail: "future-status" },
    "committee guard fails closed for an unknown candidate status",
  );
  sweepMode = "ambiguous";
  same(
    await guardSeat({ dir: "C:\\repo\\judgement-001", judgement: 1, round: 1, seat: "c1", pin }),
    { status: "alreadyRunning", agentId: "ag-live", detail: "future-status" },
    "committee guard resolves an ambiguous sweep to its one live candidate",
  );
  sweepMode = "ambiguous-two";
  same(
    await guardSeat({ dir: "C:\\repo\\judgement-001", judgement: 1, round: 1, seat: "c1", pin }),
    { status: "alreadyRunning", detail: "ambiguous" },
    "committee guard refuses multiple live ambiguous candidates",
  );
}

// ---------------------------------------------------------------- cross-runner: orchestration dispatch sequence

section("orchestration — five dead generations do not poison a dispatch");
{
  const s = src("orchestration/run-role.mjs");
  const source = [
    s.slice(s.indexOf("const REPLACEABLE_AGENT_STATUSES"), s.indexOf("async function inspectLiveness")),
    lift(s, "agentIdOf"),
    lift(s, "agentIsAlive"),
    lift(s, "ambiguousLivenessRefusal"),
    lift(s, "sweepDispatchLabels"),
  ].join("\n");
  const candidates = [];
  let labelsSeen = [];
  const findAgentByLabels = async (labels) => {
    labelsSeen = labels;
    if (candidates.length === 0) return { status: "none" };
    return { status: "found", agent: candidates[candidates.length - 1] };
  };
  const states = new Map();
  const inspectLiveness = async (agentId) => states.get(agentId) || { status: null, error: "unreadable" };
  const sweepDispatchLabels = new Function(
    "findAgentByLabels",
    "inspectLiveness",
    `${source}; return sweepDispatchLabels;`,
  )(findAgentByLabels, inspectLiveness);
  const same = (got, want, label) => check(JSON.stringify(got) === JSON.stringify(want), label, JSON.stringify(got));

  for (let generation = 1; generation <= 5; generation++) {
    same(
      await sweepDispatchLabels(["project=probe"]),
      null,
      `orchestration generation ${generation} proceeds after a dead prior generation`,
    );
    const agentId = `ag-dead-${generation}`;
    candidates.push({ agentId });
    states.set(agentId, { status: "idle" });
  }
  check(labelsSeen.includes("project=probe"), "orchestration sweep preserves its label scope");

  states.set("ag-dead-5", { status: "running" });
  same(
    await sweepDispatchLabels(["project=probe"]),
    { agentId: "ag-dead-5", detail: "running" },
    "orchestration sweep refuses a running candidate and names its id",
  );
  states.set("ag-dead-5", { status: "future-status" });
  same(
    await sweepDispatchLabels(["project=probe"]),
    { agentId: "ag-dead-5", detail: "future-status" },
    "orchestration sweep fails closed for an unknown candidate status",
  );
}

// ---------------------------------------------------------------- orchestration: output paths

section("orchestration — output paths, including the two distinct reviews");
{
  const s = src("orchestration/run-role.mjs");
  // `outputPath` reads its sibling `attemptSuffix`, so both are lifted — a function pulled out
  // without what it calls fails as a missing reference rather than as a wrong answer.
  const outputPath = new Function(
    "path",
    `${lift(s, "attemptSuffix")}; ${lift(s, "outputPath")}; return outputPath;`,
  )(path);
  const d = "D:\\run";
  eq(outputPath(d, "finder", "f001", false), path.join(d, "findings", "f001.md"), "finder");
  eq(outputPath(d, "implementer", "t001", false), path.join(d, "tasks", "t001", "result.md"), "implementer");
  eq(outputPath(d, "reviewer", "t001", false), path.join(d, "tasks", "t001", "review-1.md"), "reviewer");
  eq(outputPath(d, "reviewer", "t001", true), path.join(d, "tasks", "t001", "review-2.md"), "independent reviewer");

  // The rework loop turns only if each attempt writes its own file. Attempt 1 keeps the plain name
  // so nothing already on disk moves; later attempts are suffixed.
  eq(outputPath(d, "implementer", "t001", false, 1), path.join(d, "tasks", "t001", "result.md"), "attempt 1 is unsuffixed");
  eq(outputPath(d, "implementer", "t001", false, 2), path.join(d, "tasks", "t001", "result-a2.md"), "a rework writes its own result");
  eq(outputPath(d, "reviewer", "t001", false, 2), path.join(d, "tasks", "t001", "review-1-a2.md"), "and its own review");
  eq(outputPath(d, "reviewer", "t001", true, 2), path.join(d, "tasks", "t001", "review-2-a2.md"), "and its own cross-review");
  check(
    outputPath(d, "implementer", "t001", false, 2) !== outputPath(d, "implementer", "t001", false, 1),
    "a rework never overwrites the result under review — the guard that refuses a sealed output would block it forever",
  );
  check(
    outputPath(d, "reviewer", "t001", false) !== outputPath(d, "reviewer", "t001", true),
    "the cross-review cannot overwrite the review it is checking",
  );
}

// ---------------------------------------------------------------- orchestration: workspace records and cleanup decisions

section("orchestration ??workspace identity, partial records, cleanup outcomes, and cwd matching");
{
  const s = src("orchestration/run-role.mjs");
  const sameJson = (got, want, label) => check(JSON.stringify(got) === JSON.stringify(want), label, JSON.stringify(got));
  const launchWorkspaceRecord = new Function(
    `${lift(s, "launchWorkspaceRecord")}; return launchWorkspaceRecord;`,
  )();
  const prior = {
    version: 1,
    workspaceId: "wks-old",
    cwd: "C:\\old",
    branch: "old-branch",
    agentId: "agent-old",
    agentIds: ["agent-before", "agent-old"],
    nonce: "old-nonce",
    attempt: 1,
    createdAt: 123,
    journal: "keep only for the same workspace",
    cleanup: { status: "in-progress" },
  };
  const sameRecord = launchWorkspaceRecord({
    prior,
    identity: { workspaceId: "wks-old", cwd: "C:\\new", branch: "new-branch" },
    agentId: "agent-new",
    nonce: "new-nonce",
    attempt: 2,
    createdAt: 456,
  });
  check(sameRecord.journal === prior.journal && sameRecord.cleanup === prior.cleanup, "same workspace inherits its journal");
  check(sameRecord.createdAt === prior.createdAt, "same workspace keeps its original creation time");
  check(
    JSON.stringify(sameRecord.agentIds) === JSON.stringify(["agent-before", "agent-old", "agent-new"]),
    "same workspace merges prior agent ids without duplicates",
    JSON.stringify(sameRecord.agentIds),
  );

  const different = launchWorkspaceRecord({
    prior,
    identity: { workspaceId: "wks-new", cwd: "C:\\new", branch: "new-branch" },
    agentId: "agent-new",
    nonce: "new-nonce",
    attempt: 2,
    createdAt: 456,
  });
  check(!Object.prototype.hasOwnProperty.call(different, "journal"), "different workspace does not inherit the prior journal");
  check(!Object.prototype.hasOwnProperty.call(different, "cleanup"), "different workspace does not inherit cleanup state");
  eq(different.createdAt, 456, "different workspace gets a new creation time");

  const partialSource = [lift(s, "parseWorkspacePreamble"), lift(s, "partialWorkspaceRecord")].join("\n");
  const partialWorkspaceRecord = new Function(`${partialSource}; return partialWorkspaceRecord;`)();
  const partial = partialWorkspaceRecord({
    prior,
    response: { err: "Created workspace wks-new - new-name (new-branch)\n" },
    cwd: "C:\\new\r\n",
    agentId: "agent-new",
    nonce: "new-nonce",
    attempt: 2,
    unresolved: "preamble_id_mismatch",
  });
  eq(partial.workspaceId, "wks-new", "partial record captures the workspace id from the stderr preamble");
  eq(partial.branch, "new-branch", "partial record captures the branch from the stderr preamble");
  eq(partial.previousWorkspaceId, "wks-old", "partial record preserves the displaced workspace id");
  eq(partial.previousBranch, "old-branch", "partial record preserves the displaced branch");
  check(
    JSON.stringify(partial.agentIds) === JSON.stringify(["agent-before", "agent-old", "agent-new"]),
    "partial record merges prior agent ids",
    JSON.stringify(partial.agentIds),
  );
  eq(partial.unresolved, "preamble_id_mismatch", "partial record names why identity was unresolved");

  const identitySource = [
    lift(s, "parseWorkspacePreamble"),
    lift(s, "normalizeWorkspaceCwd"),
    lift(s, "parseWorkspaceRows"),
    lift(s, "workspaceIdentityFromRows"),
    lift(s, "resolveWorkspaceIdentity"),
  ].join("\n");
  const workspaceCwd = "C:\\Users\\Lua\\.paseo\\worktrees\\probe\\probe-pre-1";
  const fakePaseo = async (args) => {
    if (args[0] === "run") {
      return {
        code: 0,
        out: JSON.stringify({ agentId: "agent-live", cwd: workspaceCwd }),
        err: "Created workspace wks-live - probe-pre-1 (probe-pre-1)\nTip: pass --workspace <id> ...\n",
      };
    }
    check(
      JSON.stringify(args) === JSON.stringify(["workspace", "ls", "--json"]),
      "identity verification asks the fake CLI for workspace ls JSON",
      JSON.stringify(args),
    );
    return {
      code: 0,
      out: JSON.stringify([{ workspaceId: "wks-live", cwd: workspaceCwd }]),
      err: "",
    };
  };
  const resolveWorkspaceIdentity = new Function(
    "path",
    "runPaseo",
    `${identitySource}; return resolveWorkspaceIdentity;`,
  )(path, fakePaseo);
  const fakeLaunch = await fakePaseo(["run", "--json"]);
  check(!fakeLaunch.out.includes("Created workspace") && fakeLaunch.err.includes("Created workspace"), "the fake launch puts JSON on stdout and the preamble on stderr");
  const resolvedFromStderr = await resolveWorkspaceIdentity(fakeLaunch, workspaceCwd);
  sameJson(
    resolvedFromStderr,
    { ok: true, workspaceId: "wks-live", branch: "probe-pre-1", cwd: workspaceCwd },
    "stderr-only launch preamble resolves workspace identity",
  );

  const workspaceRecordError = new Function(`${lift(s, "workspaceRecordError")}; return workspaceRecordError;`)();
  eq(workspaceRecordError({ invalid: true }), "workspace_record_unreadable", "invalid JSON remains unreadable");
  eq(workspaceRecordError({ workspaceId: "wks-only" }), "workspace_record_incomplete", "parsed but incomplete JSON has its own reason");
  eq(
    workspaceRecordError({ workspaceId: "wks", cwd: "C:\\wt", branch: "branch", agentIds: ["agent"] }),
    null,
    "a complete workspace record has no record error",
  );

  const cleanupSource = [
    lift(s, "cleanupPhaseEntry"),
    lift(s, "cleanupPhaseStatus"),
    lift(s, "cleanupPhaseComplete"),
  ].join("\n");
  const cleanupPhaseComplete = new Function(`${cleanupSource}; return cleanupPhaseComplete;`)();
  check(!cleanupPhaseComplete({ cleanup: { phases: { branch: { status: "failed" } } } }, "branch"), "failed branch phase is not complete");
  check(cleanupPhaseComplete({ cleanup: { phases: { branch: { status: "already-deleted" } } } }, "branch"), "already-deleted branch phase is complete");
  check(cleanupPhaseComplete({ cleanup: { phases: { archive: { status: "already-archived" } } } }, "archive"), "already-archived workspace phase is complete");
  check(!cleanupPhaseComplete({ cleanup: { phases: { prune: { status: "failed" } } } }, "prune"), "failed prune phase is not complete");
  let persistedSummary = null;
  const writeCleanupSummary = new Function(
    "writeWorkspaceRecord",
    lift(s, "writeCleanupSummary") + "\nreturn writeCleanupSummary;",
  )((_dir, _task, value) => {
    persistedSummary = value;
  });
  const summary = writeCleanupSummary(
    "D:\\run",
    "t001",
    { cleanup: { lingeringCwd: true } },
    "already-clean",
    { lingeringCwd: false },
  );
  eq(summary.cleanup.lingeringCwd, false, "cleanup summary clears a stale lingering cwd");
  eq(persistedSummary.cleanup.lingeringCwd, false, "the persisted cleanup sidecar records lingeringCwd false");
  check(/const lingering = \{ lingeringCwd \};/.test(s), "cleanup always supplies a boolean lingering cwd value");

  const workspaceArchiveOutcome = new Function(`${lift(s, "workspaceArchiveOutcome")}; return workspaceArchiveOutcome;`)();
  const archiveCases = [
    [{ code: 0, out: "AGENT_ALREADY_ARCHIVED" }, "archived", "code zero wins over already-archived text"],
    [{ code: 1, err: "workspace already archived" }, "already-archived", "already archived is recognized"],
    [{ code: 1, err: "workspace not found" }, "already-archived", "missing workspace is already archived"],
    [{ code: 1, err: "permission denied" }, null, "an unrelated archive failure is not success"],
    [{ timedOut: true }, null, "archive timeout is unresolved"],
    [null, null, "missing archive result is unresolved"],
  ];
  for (const [input, expected, label] of archiveCases) eq(workspaceArchiveOutcome(input), expected, label);

  const gitBranchDeleteOutcome = new Function(`${lift(s, "gitBranchDeleteOutcome")}; return gitBranchDeleteOutcome;`)();
  const branchCases = [
    [{ code: 0, err: "not fully merged" }, { status: "deleted" }, "code zero wins over stale not-merged text"],
    [{ code: 1, err: "error: the branch is not fully merged" }, { status: "branch_not_merged" }, "unmerged branch is refused safely"],
    [{ code: 1, err: "branch not found" }, { status: "already-deleted" }, "missing branch is already deleted"],
    [{ code: 1, err: "permission denied" }, { status: "branch_delete_failed", detail: "permission denied" }, "other branch failure is named"],
    [{ timedOut: true }, null, "branch timeout is unresolved"],
  ];
  for (const [input, expected, label] of branchCases) sameJson(gitBranchDeleteOutcome(input), expected, label);

  const cwdSource = s.slice(s.indexOf("function normalizeWorkspaceCwd"), s.indexOf("async function resolveWorkspaceIdentity"));
  const { parseWorkspaceRows, workspaceIdentityFromRows } = new Function(
    "path",
    `${cwdSource}; return { parseWorkspaceRows, workspaceIdentityFromRows };`,
  )(path);
  const fixture = readFileSync(path.join(TEST_ROOTS.tests, "fixtures-paseo", "ls-f001.json"), "utf8");
  const rows = parseWorkspaceRows(fixture);
  const preamble = { workspaceId: "wks_0e3b5d1b8a1e4980", branch: "probe-f001-x" };
  const exact = workspaceIdentityFromRows(rows, preamble, "C:\\Users\\Lua\\.paseo\\worktrees\\0mvi3vnk\\probe-f001-x");
  check(exact.ok && exact.workspaceId === preamble.workspaceId, "captured workspace ls fixture matches the exact cwd");
  const normalized = workspaceIdentityFromRows(rows, preamble, " c:/USERS/Lua/.paseo/worktrees/0mvi3vnk/probe-f001-x/\r\n");
  check(normalized.ok, "cwd matching normalizes case, separators, trailing slash, and newlines");
  const noMatch = workspaceIdentityFromRows(rows, preamble, "C:\\Users\\Lua\\.paseo\\worktrees\\0mvi3vnk\\missing");
  sameJson(noMatch, { ok: false, reason: "workspace_unresolved", detail: "cwd_not_listed" }, "cwd with no fixture match is an error");
  const ambiguousRows = [...rows, { ...rows[1], workspaceId: "wks_duplicate" }];
  sameJson(
    workspaceIdentityFromRows(ambiguousRows, preamble, rows[1].cwd),
    { ok: false, reason: "workspace_ambiguous", detail: "2_cwd_matches" },
    "two exact cwd matches are ambiguous",
  );
}

// ---------------------------------------------------------------- orchestration: shell guards, vectors, and cleanup warning surface

section("orchestration ??liveness shell guard, workspace warnings, and launch vectors");
{
  const s = src("orchestration/run-role.mjs");
  let inspectCalls = 0;
  let inspectedArgs = null;
  const inspectLiveness = new Function(
    "resolvePaseo",
    "assertShellSafe",
    "inspectAgent",
    "readAgentState",
    `${lift(s, "inspectLiveness")}; return inspectLiveness;`,
  )(
    () => "paseo.cmd",
    (cli, args) => {
      inspectedArgs = [cli, ...args];
      return TRANSPORT.assertShellSafe(cli, args);
    },
    async () => {
      inspectCalls++;
      return { status: "running" };
    },
    (value) => value,
  );
  const unsafe = await inspectLiveness("agent_%TEMP%");
  eq(unsafe.error, "argument_contains_percent", "percent-bearing agent id is refused by the liveness guard");
  eq(inspectCalls, 0, "the unsafe id is refused before any inspect CLI call");
  check(JSON.stringify(inspectedArgs) === JSON.stringify(["paseo.cmd", "inspect", "agent_%TEMP%", "--json"]), "liveness guards the exact inspect vector");
  const safe = await inspectLiveness("agent-safe");
  eq(safe.status, "running", "a shell-safe agent id reaches inspect");
  eq(inspectCalls, 1, "only the safe id reached the inspect stub");

  const cleanupOutput = new Function(`${lift(s, "cleanupOutput")}; return cleanupOutput;`)();
  const warned = cleanupOutput({ workspaceId: "wks", cwd: "C:\\wt", branch: "b", agentIds: ["a"], unresolved: "preamble_id_mismatch" }, "t001", "cleaned");
  eq(warned.warning, "preamble_id_mismatch", "cleanup output warns when identity was unresolved");

  check(/args\.push\("--workspace", recordedWorkspace\.workspaceId\)/.test(s), "rework vector carries the recorded workspace id");
  check(/--worktree-slug/.test(s) && /--new-branch/.test(s) && /--new-workspace/.test(s), "first implementer vector carries slug, branch, and worktree flags");
  const implementerVector = [
    "run", "-d", "--provider", "codex",
    "--worktree-slug", "r002-t005", "--new-branch", "r002-t005", "--new-workspace", "worktree",
    "--cwd", "C:\\repo", "--title", "Orchestration R002 Implementer T005", "--json", "prompt",
  ];
  check(TRANSPORT.assertShellSafe("paseo.cmd", implementerVector).ok, "the implementer vector passes the shell guard");
  check(
    /if \(o\.role === "implementer" && o\.worktree\)[\s\S]*?else if \(o\.role === "implementer" && o\.attempt > 1 && recordedWorkspace\)/.test(s),
    "rework and worktree vectors are mutually exclusive branches",
  );
  check(/workspaceRecordError\(recordedWorkspace\)/.test(s) && /recordedWorkspace\.unresolved/.test(s), "rework consumes unresolved records with a warning");
}

// ---------------------------------------------------------------- loop: outcome parsing

section("loop — reading an orchestrator's outcome");
{
  const s = src("arbiter-loop/loop-run.mjs");
  const head = s.slice(s.indexOf("const OUTCOME_STATUSES"), s.indexOf("function orchestratorPrompt"));
  const orchestrationOutcome = new Function(
    "existsSync",
    "readFileSync",
    "path",
    `${head}; return orchestrationOutcome;`,
  )(existsSync, readFileSync, path);
  const parseLeftovers = new Function(`${head}; return parseLeftovers;`)();

  const dir = path.join(os.tmpdir(), "runner-test-loop");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const write = (t) => writeFileSync(path.join(dir, "outcome.md"), t);

  eq(orchestrationOutcome(dir), null, "no outcome file means the stage is not finished");
  write("# Outcome\n\nstatus: shipped\n");
  eq(orchestrationOutcome(dir).status, "shipped", "the contract form");
  // The form that actually shipped work and was recorded as a stopped chain.
  write("# Outcome — Run 001\n\n## Status: `shipped`\n\nMerged.\n");
  eq(orchestrationOutcome(dir).status, "shipped", "a markdown heading with backticks still reads as shipped");
  write("# Outcome\n\n**status:** escalated\n");
  eq(orchestrationOutcome(dir).status, "escalated", "bold");
  write("# Outcome\n\nstatus: failed-procedural\n");
  eq(orchestrationOutcome(dir).status, "failed-procedural", "a hyphenated status");
  write("# Outcome\n\nThe run was stopped by a human.\n");
  eq(orchestrationOutcome(dir).status, "stopped", "a single status word in prose is enough");
  write("# Outcome\n\nnot shipped; escalated instead\n");
  eq(orchestrationOutcome(dir).status, "unknown", "two candidates is ambiguous, and ambiguity is not a guess");
  const emptyBlock = [
    "# Outcome",
    "",
    "status: shipped",
    "",
    "## Leftovers",
    "",
    "```json",
    '{"tasks":[]}',
    "```",
    "",
  ].join("\n");
  const same = (got, want, label) => check(JSON.stringify(got) === JSON.stringify(want), label, JSON.stringify(got));
  same(parseLeftovers(emptyBlock), { ok: true, count: 0 }, "an empty leftovers block parses as zero");
  const twoLeftovers = emptyBlock.replace('{"tasks":[]}', '{"tasks":[{"task":"t001"},{"task":"t002"}]}');
  same(parseLeftovers({ text: twoLeftovers }), { ok: true, count: 2 }, "the parser counts each leftover task");
  same(parseLeftovers("# Outcome\n\nstatus: shipped\n"), { ok: false, reason: "leftovers_block_missing" }, "a missing leftovers block takes the warning path");
  rmSync(dir, { recursive: true, force: true });

  const modeSource = [
    s.slice(s.indexOf("const NONINTERACTIVE_MODES"), s.indexOf("function loopConfigModeError")),
    lift(s, "loopConfigModeError"),
  ].join("\n");
  const loopConfigModeError = new Function(`${modeSource}; return loopConfigModeError;`)();
  const modeError = loopConfigModeError({
    arbiter: { provider: "claude", mode: "acceptEdits" },
    orchestrator: { provider: "claude", mode: "bypassPermissions" },
  });
  eq(modeError.reason, "loop_config_noninteractive_mode_invalid", "prompting mode has a named config error");
  check(
    modeError.message.includes("got acceptEdits (expected one of: bypassPermissions)"),
    "mode error names the accepted noninteractive set",
  );
}

// ---------------------------------------------------------------- loop/plugin: detached env and entry vectors

section("loop ??detached environment, inherited transport environment, and entry guards");
{
  const loop = src("arbiter-loop/loop-run.mjs");
  const relaunchSource = lift(loop, "relaunchDetached").replace(
    "fileURLToPath(import.meta.url)",
    JSON.stringify("loop-run.mjs"),
  );
  let spawnOptions = null;
  const relaunchDetached = new Function(
    "openSync",
    "spawn",
    relaunchSource + "\nreturn relaunchDetached;",
  )(
    () => 3,
    (_exe, _args, options) => {
      spawnOptions = options;
      return { pid: 42, unref() {} };
    },
  );
  const callerKeys = ["PASEO_AGENT_ID", "PASEO_AGENT_CWD", "PASEO_WORKSPACE_ID"];
  const previous = Object.fromEntries(callerKeys.map((key) => [key, process.env[key]]));
  try {
    for (const key of callerKeys) process.env[key] = "caller-" + key;
    relaunchDetached(["--problem", "C:\\problem.md", "--detach"]);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  check(!!spawnOptions && callerKeys.every((key) => !(key in spawnOptions.env)), "detached stages scrub all caller PASEO binding keys");
  const transportSource = readFileSync(TEST_ROOTS.transport, "utf8");
  check(/env:\s*process\.env/.test(transportSource), "runPaseo continues to inherit the caller environment");

  if (!IS_REPOSITORY_LAYOUT) {
    console.log("SKIP  plugin-vector checks (no committee-plugin source in deployed layout)");
  } else {
    const pluginPath = path.join(path.dirname(REPO_MARKER), "committee-plugin", "committee.server.ts");
    const pluginSource = readFileSync(pluginPath, "utf8");
    const start = pluginSource.indexOf("export function startLoopImpl");
    const end = pluginSource.indexOf("\n  child.unref()", start);
    const startVector = pluginSource.slice(start, end);
    const flags = [...startVector.matchAll(/"(--[a-z-]+)"/g)].map((match) => match[1]);
    const same = (got, want, label) => check(JSON.stringify(got) === JSON.stringify(want), label, JSON.stringify(got));
    same(flags, ["--problem", "--repo", "--project", "--max-judgements"], "plugin start vector has exactly four chain flags");
    check(!startVector.includes("--from-judgement"), "plugin start vector has no adoption flag");
  }

  const worktreeRepo = path.join(os.homedir(), ".paseo", "worktrees", "generated-project");
  const guarded = await DRIVER.runChain({ problem: "unused", repo: worktreeRepo, maxJudgements: 1 }, { runStage: async () => ({ ok: true }) });
  eq(guarded.reason, "repo_inside_paseo_worktrees", "entry guard refuses a worktree as the repository");
}

// ---------------------------------------------------------------- provenance

/// One claim, repeated in five places across four files, and false in all of them: the command-line
// argument guard was credited to "Judgement 002, converged verdict". Re-verified before this check
// was written, and again when it was widened. The comment and the constant both arrive fully formed
// in baseline commit 37229b1, authored 2026-08-25 12:58:54, while the j002 verdict file it cites was
// not written until 20:30:32 that evening and its first round did not open until 19:57 — seven hours
// later. j002 judged worktree lifecycle and Arbiter adoption; "cmd.exe" does not appear anywhere in
// its directory, nor "command line", nor "winQuote", nor any ceiling.
//
// Four of the five were still standing after the credit was called false and one instance deleted,
// including the sentence deleted from the transport, still present verbatim in the role runner. A
// false pedigree is worse than no pedigree: it makes a number look decided when nobody decided it,
// which is precisely how 2000 survived unexamined for as long as it did.
//
// The REASONING those comments carry — guard the whole argument vector, not the prompt alone — is
// correct on its own and stays. Only the attribution goes, and this keeps it gone.
//
// TWO SPELLINGS AND FIVE FILES. The first version of this check searched /judgement\s+002/i over the
// four .mjs sources. It matched neither `j002` — the form jidOf() actually produces, and the form
// the prose uses — nor the architecture document, where the claim also lived. Restoring
// `// j002's verdict applies here too` at the role runner's guard left all 354 runner checks and all
// five suites green.
//
// A bare j002 search would be wrong in the other direction: j002 is a real judgement and this
// repository legitimately names it — as the worked example of a walkable chain, and as the proof
// that the committee protocol ran. What is false is j002 credited FOR THIS SUBJECT, so both halves
// are required, and the subject is matched over a small window because a wrapped paragraph puts the
// id and the claim on different lines. That window is how loop-architecture.md:432 was found on the
// way: it credited j002 with finding the `winQuote`/percent defect in the transport, which the same
// timestamps refute — and the excerpt-labelling defect it names alongside was already fixed in
// j001's round-2 document at 13:45, hours before j002 opened.
section("provenance — nothing credits judgement 002 for the command-line guard");
{
  const CREDIT_ID = /\bj002\b|\bjudgement\s+002\b/i;
  const SUBJECT =
    /argument[ -]vector|command[ -]line|shell guard|assertShellSafe|winQuote|cmd\.exe|MAX_COMMAND_LINE|percent|ceiling/i;
  const WINDOW = 2;
  const flaggedLines = (text) => {
    const lines = text.split("\n");
    return lines
      .map((line, i) => [i + 1, line])
      .filter(([, line]) => CREDIT_ID.test(line))
      .filter(([n]) => SUBJECT.test(lines.slice(Math.max(0, n - 1 - WINDOW), n + WINDOW).join(" ")));
  };

  const architecture = path.join(path.dirname(REPO_MARKER), "loop-architecture.md");
  const sources = [
    ["lib/paseo-transport.mjs", readFileSync(TEST_ROOTS.transport, "utf8")],
    ["committee/spawn-round.mjs", src("committee/spawn-round.mjs")],
    ["orchestration/run-role.mjs", src("orchestration/run-role.mjs")],
    ["arbiter-loop/loop-run.mjs", src("arbiter-loop/loop-run.mjs")],
  ];
  // The document ships with the repository, beside DEPLOY.md, not with the deployed machinery.
  // Missing where it should be present is a failure rather than a skip: a check that quietly covers
  // one file fewer than it claims is the shape of the gap being closed here.
  if (IS_REPOSITORY_LAYOUT) {
    check(existsSync(architecture), "the architecture document is where the provenance check expects it", architecture);
    if (existsSync(architecture)) sources.push(["loop-architecture.md", readFileSync(architecture, "utf8")]);
  }
  for (const [name, text] of sources) {
    const hits = flaggedLines(text);
    check(
      hits.length === 0,
      `${name} credits judgement 002 with nothing about the command line`,
      hits.map(([n, line]) => `line ${n}: ${line.trim().slice(0, 70)}`).join(" | "),
    );
  }

  // Non-vacuity, both directions, against text written here rather than against whatever the sources
  // happen to say today. The rule has to tell a credit from an ordinary mention or it is either
  // useless or unusable.
  const fires = (text) => flaggedLines(text).length > 0;
  check(fires("// Guard the whole argument vector. j002's verdict applies here too."), "the rule catches the j002 spelling");
  check(
    fires("// Guard the whole argument vector, not the prompt alone.\n// Judgement 002, converged verdict, decided this."),
    "and the prose spelling, wrapped onto a line of its own",
  );
  check(
    !fires("So `j001 → r001 → escalation-001 → j002 → r002` is walkable from either end."),
    "and leaves an ordinary mention of j002 alone",
  );
  check(!fires("// The ceiling stands below the wall that was measured."), "and does not fire on the subject with no credit beside it");
}


// ---------------------------------------------------------------- loop: escalation question

section("loop — the escalated question and the repeat brake");
{
  const s = src("arbiter-loop/loop-run.mjs");
  const stopwords = s.slice(s.indexOf("const QUESTION_STOPWORDS"), s.indexOf("]);", s.indexOf("const QUESTION_STOPWORDS")) + 3);
  const body = [
    stopwords,
    lift(s, "escalationQuestion"),
    lift(s, "stem"),
    lift(s, "questionWords"),
    lift(s, "alreadyAsked"),
    "return { escalationQuestion, alreadyAsked };",
  ].join("\n");
  const { escalationQuestion, alreadyAsked } = new Function(
    "existsSync",
    "readdirSync",
    "readFileSync",
    "path",
    body,
  )(existsSync, (await import("node:fs")).readdirSync, readFileSync, path);

  const dir = path.join(os.tmpdir(), "runner-test-esc");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });

  eq(escalationQuestion(dir), null, "no escalation file means no question");
  writeFileSync(
    path.join(dir, "escalation-001.md"),
    "# Escalation\n\n## What stopped it\n\nblah\n\n## Question\n\nShould the cache expire on a timer or on write?\n",
  );
  const q = escalationQuestion(dir);
  check(!!q && /cache expire/.test(q), "the Question section is extracted, not the whole file", q);
  check(!!q && !/What stopped it/.test(q), "  and the surrounding narrative is left out");

  // Later escalations supersede earlier ones.
  writeFileSync(path.join(dir, "escalation-002.md"), "# Escalation\n\n## Question\n\nShould retries be capped?\n");
  check(/retries be capped/.test(escalationQuestion(dir)), "the latest escalation is the one read");

  eq(alreadyAsked("Should retries be capped?", []), false, "a first question is not a repeat");
  eq(alreadyAsked("Should retries be capped?", ["Should retries be capped?"]), true, "an identical question is");
  eq(
    alreadyAsked("Is capping the retry count the right call here?", ["Should retries be capped?"]),
    true,
    "and so is the same question reworded",
  );
  eq(
    alreadyAsked("Should the log level default to debug?", ["Should retries be capped?"]),
    false,
    "an unrelated question is not",
  );
  rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- loop: stage launch length

// The driver's stage prompts are the longest thing this system puts on a command line. One of them
// used to grow with the chain: each escalation appended a whole capped question to the next
// orchestrator prompt, and with the old 2000-character ceiling a single escalation was already
// enough to refuse the next launch as command_line_too_long — a chain dying at its last stage, hours
// in, over the length of a sentence. Nothing measured them before this section existed.
//
// That growth is gone. The brake list travels as a file in the run directory and the prompt names
// its path, so the launch carries one absolute filename and a count whether the chain has asked one
// question or fifty. What is measured here therefore changed shape: the orchestrator now HAS a worst
// case, and it is budgeted rather than only bounded by the ceiling.
//
// BOTH non-fast driver stage launches are measured here. The first version of this section budgeted
// only the orchestrator, and the arbiter — the longer of the two — was never measured at all: it
// exceeded that budget by 294 characters on the day the budget was written, unnoticed, because
// nothing looked. Adding 200 characters to arbiterPrompt left all five suites green.
//
// Five separate things are asserted and they must not be collapsed:
//
//   * each launch fits under the transport ceiling — the guard that decides whether the stage can
//     start at all;
//   * each stage's launch fits its OWN budget, a tighter number owned by this test, with the
//     orchestrator budgeted twice: once bare and once carrying the brake;
//   * the question cap is read out of the driver, never chosen here;
//   * the brake costs the same at one question and at fifty;
//   * every prompt shape the driver can build survives assertPromptSane, including the shapes where
//     an absent value would otherwise be interpolated.
//
// The budgets are PER STAGE rather than one shared number, and that is a decision, not an accident
// of measurement. The arbiter prompt is legitimately the longer of the two: it carries the ready
// marker contract, a field-by-field JSON specification that has to be exact, and the escalation seed
// sentence on every reopened chain. A single shared budget would have to be set at the arbiter's
// figure, which would hand the orchestrator roughly 480 characters of room to grow into unnoticed —
// the exact failure a budget tighter than the ceiling exists to catch. Raising any of them is a
// decision too, the same rule as PROMPT_BUDGET above and for the same reason.
//
// No slack figure is written into this comment. The previous one said a 1433-character launch had
// 4567 characters of slack while the fixture it annotated measured 1453, in the branch whose whole
// thesis is measured-not-assumed. Every number below is printed by the check that measured it.
section("loop — both stage launches fit the ceiling, and each prompt fits its own budget");
{
  const s = src("arbiter-loop/loop-run.mjs");
  const orchestratorPrompt = new Function(`${lift(s, "orchestratorPrompt")}; return orchestratorPrompt;`)();
  // `jidOf` is a const arrow rather than a declaration, so it is taken from the source by its own
  // text; readyMarkerPath is then the shipped one, not a replica of it.
  const jidOf = new Function(`${/const jidOf = [^;]+;/.exec(s)[0]} return jidOf;`)();
  const readyMarkerPath = new Function("path", "jidOf", `${lift(s, "readyMarkerPath")}; return readyMarkerPath;`)(path, jidOf);
  const arbiterPrompt = new Function(
    "path",
    "readyMarkerPath",
    `${lift(s, "arbiterPrompt")}; return arbiterPrompt;`,
  )(path, readyMarkerPath);

  // Fixed, realistic, machine-independent paths in the layout the driver actually creates:
  // loop-run.mjs:1032-1033 puts judgements under <Documents>\Committee\<project> and runs under
  // <Documents>\Orchestration\<project>. The previous fixture used a
  // ...\Arbiter\.committee\chains\<project>\run-014 path and called it "a chain directory inside a
  // real repository"; the driver has never created that layout. The measurement must not depend on
  // whose machine runs the suite, so resolvePaseo() and homedir() are deliberately not used.
  const CLI = String.raw`C:\Users\Someone\AppData\Local\Programs\Paseo\resources\bin\paseo.cmd`;
  const DOCS = String.raw`C:\Users\Someone\Documents`;
  const PROBLEM = String.raw`C:\Users\Someone\.committee\problems\chain-ux-fixes-2026-08-25.md`;
  const REPO_PATH = String.raw`C:\Users\Someone\Documents\Arbiter`;
  const PROJECT = "generated-project";

  const judgementDir = (project) => `${DOCS}\\Committee\\${project}\\judgement-003`;
  const runDir = (project) => `${DOCS}\\Orchestration\\${project}\\run-014`;
  const lineLength = (args) => [TRANSPORT.winQuote(CLI), ...args.map(TRANSPORT.winQuote)].join(" ").length;

  // The vector is BUILT BY THE DRIVER, not mirrored here. The previous fixture spelled the flags
  // out under a comment reading "Mirrors runDriver's argument vector flag for flag", and nothing
  // enforced it: inserting `args.push("--tag", "v".repeat(99))` into runDriver left all 329 runner
  // checks green while the real arbiter launch measured 2004 against a 2000-character budget. A
  // comment is not a check. driverLaunchArgs is lifted out of the shipped source and called.
  //
  // Two things remain fixtures, and deliberately. The stage cfg is one: loopConfig() reads
  // COMMITTEE_HOME/loop.json, and a measurement that changes with the operator's own settings
  // measures nothing — so the slot is written out here and checked against the driver's fallback by
  // key, so a new configurable flag that reaches the vector fails here rather than growing the real
  // launch unmeasured. The labels and title are the other: they are literals at the two call sites
  // inside runChain, which cannot be lifted without lifting the chain loop itself.
  const driverLaunchArgs = new Function(`${lift(s, "driverLaunchArgs")}; return driverLaunchArgs;`)();
  const CFG = { provider: "claude", model: "claude-opus-5", thinking: "high", mode: "bypassPermissions", fast: false };
  const fallbackSlotKeys = (() => {
    const m = /arbiter:\s*\{([^}]*)\}/.exec(lift(s, "loopConfig"));
    return m ? m[1].split(",").map((kv) => kv.split(":")[0].trim()).filter(Boolean).sort().join(" ") : "";
  })();
  eq(
    fallbackSlotKeys,
    Object.keys(CFG).sort().join(" "),
    "the measured stage config carries exactly the keys the driver's own fallback slot does",
  );

  const orchestratorLaunch = (project, prompt) =>
    lineLength(
      driverLaunchArgs({
        cwd: runDir(project),
        labels: [`chain=${project}`, "stage=orchestrator", "run=r014"],
        title: "Loop Orchestrator R014",
        prompt,
        cfg: CFG,
      }),
    );
  const arbiterLaunch = (project, prompt) =>
    lineLength(
      driverLaunchArgs({
        cwd: judgementDir(project),
        labels: [`chain=${project}`, "stage=arbiter", "judgement=j003"],
        title: "Loop Arbiter J003",
        prompt,
        cfg: CFG,
      }),
    );

  // The per-question cap is READ from the driver, never chosen here. The previous fixture
  // hard-coded 400 under a comment asserting that escalationQuestion() slices to 400 — true then,
  // but nothing checked it. Changing that slice to 800 left all 303 runner checks green while the
  // real cost per round doubled and real headroom fell from ten rounds to five.
  //
  // What the cap bounds changed with the brake. It used to bound a command line; it now bounds the
  // file the driver writes and the line it appends to the chain log. It is still read rather than
  // assumed, because a cap that quietly stops capping is the same defect wherever the text lands.
  const escalationQuestion = new Function(
    "existsSync",
    "readdirSync",
    "readFileSync",
    "path",
    [lift(s, "escalationQuestion"), "return escalationQuestion;"].join("\n"),
  )(existsSync, readdirSync, readFileSync, path);
  const capDir = path.join(os.tmpdir(), "runner-test-question-cap");
  rmSync(capDir, { recursive: true, force: true });
  mkdirSync(capDir, { recursive: true });
  writeFileSync(path.join(capDir, "escalation-001.md"), `# Escalation\n\n## Question\n\n${"w".repeat(20000)}\n`);
  const QUESTION_MAX = escalationQuestion(capDir).length;
  check(QUESTION_MAX < 20000, `the driver caps an escalated question rather than passing it through (${QUESTION_MAX})`);
  check(
    QUESTION_MAX <= 400,
    `and the cap has not grown past the 400 characters this section's headroom is derived from (${QUESTION_MAX})`,
  );

  // The brake list travels as a path in the run directory the orchestrator is already launched into,
  // so the launch carries one absolute filename and a count — never the questions.
  const ASKED_FILE = `${runDir(PROJECT)}\\asked-questions.md`;
  const askedFileFor = (project) => `${runDir(project)}\\asked-questions.md`;
  const orchestratorWith = (n, project = PROJECT) =>
    orchestratorLaunch(
      project,
      orchestratorPrompt({
        dir: runDir(project),
        runNo: 14,
        repo: REPO_PATH,
        verdictFile: `${DOCS}\\Committee\\${project}\\judgement-003\\j003-verdict.md`,
        askedFile: n > 0 ? askedFileFor(project) : null,
        askedCount: n,
      }),
    );
  const arbiterWith = (seeded, project = PROJECT) =>
    arbiterLaunch(
      project,
      arbiterPrompt({
        dir: judgementDir(project),
        n: 3,
        problemFile: PROBLEM,
        repo: REPO_PATH,
        seed: seeded ? `${runDir(project)}\\escalation-001.md` : null,
      }),
    );

  // One budget per stage. Held against the shared 1600 the branch wrote, the arbiter fails at
  // 1894/1600 — it was over budget the day the budget was written and nothing looked. The two
  // honest ways out are one shared budget raised to 2000, or a budget each. A shared 2000 would
  // give the orchestrator 587 characters of unnoticed room, which is more than a whole escalated
  // question and more than the entire ready-marker contract; the tighter number would have stopped
  // meaning anything for the stage it was originally written for. So: a budget each, each roughly
  // 100-200 characters above its measured launch — tight enough that any material sentence added to
  // either prompt fails here rather than at a launch hours into a chain.
  //
  // The orchestrator has TWO, and that is the same argument applied to itself. Its brake-carrying
  // launch is now a fixed shape — a path and a count — so for the first time it HAS a worst case
  // that can be budgeted at all; while the questions were inlined it grew without bound and only the
  // base could be pinned. Budgeting only the base would now budget the easy path, which is exactly
  // the objection this section already makes to the unseeded arbiter. Budgeting only the worst case
  // would hand the base 400-odd characters of unnoticed room. Both, then.
  const ORCHESTRATOR_LAUNCH_BUDGET = 1600;
  const ORCHESTRATOR_BRAKE_BUDGET = 2000;
  const ARBITER_LAUNCH_BUDGET = 2000;
  const orchestratorBase = orchestratorWith(0);
  const orchestratorBraked = orchestratorWith(1);
  // Seeded is the arbiter's real worst case: every chain that reopens after an escalation launches
  // its arbiter with the seed sentence, so budgeting the unseeded one would budget the easy path.
  const arbiterBase = arbiterWith(true);
  check(
    orchestratorBase <= ORCHESTRATOR_LAUNCH_BUDGET,
    `base orchestrator launch fits its own budget (${orchestratorBase}/${ORCHESTRATOR_LAUNCH_BUDGET})`,
  );
  check(
    orchestratorBraked <= ORCHESTRATOR_BRAKE_BUDGET,
    `orchestrator launch carrying the brake fits its own budget (${orchestratorBraked}/${ORCHESTRATOR_BRAKE_BUDGET})`,
  );
  check(
    arbiterBase <= ARBITER_LAUNCH_BUDGET,
    `seeded arbiter launch fits its own budget (${arbiterBase}/${ARBITER_LAUNCH_BUDGET})`,
  );
  const seedCost = arbiterBase - arbiterWith(false);
  check(
    seedCost > 0 && seedCost < QUESTION_MAX,
    `the escalation seed costs the arbiter one sentence and a path (${seedCost})`,
  );

  // The regression this ceiling was raised for. A chain that escalates several times must still be
  // able to launch its next stage. Asserted against the real constant, so the guard stays live: if
  // the prompt grows past what the ceiling allows, this fails here rather than at launch.
  for (const n of [1, 2, 3]) {
    const len = orchestratorWith(n);
    check(
      len <= TRANSPORT.MAX_COMMAND_LINE,
      `orchestrator launch with ${n} asked question(s) fits the ceiling (${len}/${TRANSPORT.MAX_COMMAND_LINE})`,
    );
  }

  // The property that made the ceiling reachable in the first place is gone, and this is where that
  // is recorded as a measurement rather than as a claim. Each further asked question used to add a
  // whole capped question to the launch; it now adds nothing. Two questions and fifty produce the
  // same prompt but for the digits of the count.
  const brakeOne = orchestratorWith(1);
  const brakeMany = orchestratorWith(50);
  check(
    brakeMany - brakeOne <= 2,
    `the brake list costs the same at 1 question and at 50 (${brakeOne} then ${brakeMany})`,
  );
  // Stated apart from the path it names, because that path's length belongs to the run directory
  // rather than to this design — the same sentence costs more under a deeper Documents root, and
  // that says nothing about the brake.
  const brakeProse = brakeOne - orchestratorBase - ASKED_FILE.length;
  check(
    brakeProse < QUESTION_MAX,
    `and the brake's own words cost less than one capped question (${brakeProse} vs ${QUESTION_MAX})`,
  );

  // Non-vacuity for the raised ceiling now rests HERE rather than on the orchestrator. That is a
  // real change and it is stated plainly: the orchestrator's overflow was cured at its source — the
  // questions are not on the command line at all — so a fixture claiming "one asked question did not
  // fit 2000" would no longer be measuring anything the driver does. This second overflow is
  // untouched by that fix and still real. It involves no escalated question: every chain that
  // reopens after an escalation launches its next arbiter with a seed sentence naming the escalation
  // file, and that alone crossed the old ceiling at a project name no longer than a descriptive one.
  // The crossing point is SEARCHED FOR rather than chosen, so this records a measurement instead of
  // a fixture flattering itself.
  const OLD_CEILING = 2000;
  const seededCrossover = (() => {
    for (let n = 1; n <= 200; n++) if (arbiterWith(true, "p".repeat(n)) > OLD_CEILING) return n;
    return null;
  })();
  check(
    seededCrossover !== null && seededCrossover <= 40,
    `a seeded arbiter launch broke the old ${OLD_CEILING} ceiling at a project name of only ` +
      `${seededCrossover} characters, with no escalated question in it`,
  );
  if (seededCrossover !== null) {
    const len = arbiterWith(true, "p".repeat(seededCrossover));
    check(
      len <= TRANSPORT.MAX_COMMAND_LINE,
      `  and that same seeded arbiter launch fits the ceiling this branch set (${len}/${TRANSPORT.MAX_COMMAND_LINE})`,
    );
  }

  // A question written the way agents write. The headline claim above was established only for
  // percent-free, prose-free text, because the fixture feeds a count and a path that can never
  // contain one. Both guards standing in front of a stage launch were written for machine-generated
  // strings, and ordinary prose trips both:
  //
  //   * assertShellSafe refuses ANY '%' in ANY argument on win32, before the length check;
  //   * assertPromptSane refuses /\bNaN\b|\bundefined\b|\[object Object\]/ anywhere in the prompt —
  //     not win32-only — under `prompt_interpolation_broken`, a reason that names a driver
  //     interpolation bug that does not exist.
  //
  // So the question below carries every shape that was fatal, is driven through the REAL driver
  // function that reads it, and the prompt built for the next stage is driven through the REAL
  // guards. The assertion is that the question is untouched and the launch is unaffected, which is
  // only true because the two never meet.
  const HOSTILE =
    "The cache hit rate sits near 40% after the change and `i % 2` still picks the shard; " +
    "should %TEMP% be honoured when the finder returns undefined for a missing brief, " +
    "or is NaN the better sentinel there?";
  writeFileSync(path.join(capDir, "escalation-002.md"), `# Escalation\n\n## Question\n\n${HOSTILE}\n`);
  const hostileQuestion = escalationQuestion(capDir);
  eq(hostileQuestion, HOSTILE, "the driver hands the escalated question on byte for byte");

  const braked = orchestratorPrompt({
    dir: runDir(PROJECT),
    runNo: 14,
    repo: REPO_PATH,
    verdictFile: `${DOCS}\\Committee\\${PROJECT}\\judgement-003\\j003-verdict.md`,
    askedFile: ASKED_FILE,
    askedCount: 1,
  });
  check(braked.includes(ASKED_FILE), "the braked prompt names the list's absolute path");
  check(!braked.includes("cache hit rate"), "and carries none of the question it stands for");
  const brakedArgs = [
    "run", "--provider", "claude", "--model", "claude-opus-5",
    "--thinking", "high", "--mode", "bypassPermissions",
    "-d", "--cwd", runDir(PROJECT), "--title", "Loop Orchestrator R014",
    "--label", `chain=${PROJECT}`, "--label", "stage=orchestrator", "--label", "run=r014",
    "--json", braked,
  ];
  eq(TRANSPORT.assertShellSafe(CLI, brakedArgs).ok, true, "a braked stage launch passes the real transport shell guard");

  // Guard (b) applies to the WHOLE prompt, so every shape the driver can build is driven through it
  // — including the two that interpolate an absent value. `askedFile: null` with a count of 0 must
  // not leave a literal "null" or "undefined" anywhere, and the same for a seedless arbiter.
  const sane = [
    ["orchestrator, no brake", orchestratorPrompt({ dir: runDir(PROJECT), runNo: 14, repo: REPO_PATH, verdictFile: `${DOCS}\\v.md`, askedFile: null, askedCount: 0 }), runDir(PROJECT)],
    ["orchestrator, brake", braked, runDir(PROJECT)],
    ["orchestrator, brake with a large count", orchestratorPrompt({ dir: runDir(PROJECT), runNo: 14, repo: REPO_PATH, verdictFile: `${DOCS}\\v.md`, askedFile: ASKED_FILE, askedCount: 50 }), runDir(PROJECT)],
    ["arbiter, unseeded", arbiterPrompt({ dir: judgementDir(PROJECT), n: 3, problemFile: PROBLEM, repo: REPO_PATH, seed: null }), judgementDir(PROJECT)],
    ["arbiter, seeded", arbiterPrompt({ dir: judgementDir(PROJECT), n: 3, problemFile: PROBLEM, repo: REPO_PATH, seed: `${runDir(PROJECT)}\\escalation-001.md` }), judgementDir(PROJECT)],
  ];
  for (const [label, prompt, cwd] of sane) {
    const verdict = TRANSPORT.assertPromptSane(prompt, [cwd]);
    check(verdict.ok, `${label}: survives the prompt sanity gate`, verdict.reason || "");
    check(!/\bnull\b/.test(prompt), `${label}: interpolates no absent value`);
  }

  // The brake sentence must be absent, not merely empty, when nothing has been asked: an
  // orchestrator told to read a file the driver never wrote would go looking for it.
  const unbraked = sane[0][1];
  check(!unbraked.includes("asked-questions.md"), "a first run is never sent after a list that does not exist");

  rmSync(capDir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- fast mode: config boundaries, launch vectors, and blinding

section("fast mode: strict config boundaries, bridge threading, and disclosure");
{
  const committee = src("committee/spawn-round.mjs");
  const orchestration = src("orchestration/run-role.mjs");
  const loop = src("arbiter-loop/loop-run.mjs");
  const badValues = [null, 0, 1, "false", {}, []];

  for (const value of [undefined, false, true, ...badValues]) {
    const valid = TRANSPORT.assertFastMode(value, "probe.fast").ok;
    eq(valid, value === undefined || typeof value === "boolean", `shared fast validator handles ${JSON.stringify(value)}`);
  }

  check(committee.includes("fast: s.fast === true"), "seat pins freeze fast with a strict true check");
  check(committee.includes("assertFastMode(pin.seats?.[seat]?.fast"), "loaded seat pins validate fast before use");
  check(committee.includes('fail("pin_fast_invalid"'), "corrupt seat pins have a named refusal");
  check(committee.includes("cfg.fast === true") && committee.includes("launchFastAgent"), "committee fast seats use the bridge only when enabled");
  check(committee.includes("{ timeoutMs: LAUNCH_TIMEOUT_MS }"), "committee passes its launch timeout to the bridge");
  check(/bits\.push\(`fast \$\{s\.fast === true/.test(committee), "seat disclosure appends strict fast on/off state");
  check(!/\bfast\b/.test(lift(committee, "seatLabels")), "fast is not added to committee labels");
  check(!/\bfast\b/.test(lift(committee, "memberPrompt")), "fast is not added to member prompts");

  check(orchestration.includes("let fast = roleCfg.fast === true"), "ordinary role runs read fast strictly");
  check(orchestration.includes("fast = cfg.reviewer.independentFast === true"), "swapped cross-reviews read independentFast strictly");
  check(orchestration.includes("launchFastAgent"), "role fast runs use the bridge");
  check(orchestration.includes("newWorkspace: \"worktree\""), "fast implementer launches preserve new-worktree semantics");
  check(orchestration.includes("worktreeSlug:") && orchestration.includes("newBranch:"), "fast implementer launches preserve slug and branch");

  let fastSeatCalls = 0;
  let ordinarySeatCalls = 0;
  let seatShellGuards = 0;
  let seatReservationsReleased = 0;
  let fastSeatLaunch = null;
  // Built through a factory so the refusal case below differs from the ordinary one in exactly one
  // stub: the guard's answer. Everything else — the same lifted spawnSeat, the same counters — is
  // shared, so a difference in what happens can only come from the guard.
  const makeSpawnSeat = (overrides = {}) => new Function(
    "memberSkillInstalled",
    "releaseReservation",
    "seatLabels",
    "memberPrompt",
    "assertShellSafe",
    "resolvePaseo",
    "staggerSameProvider",
    "parseDuration",
    "restampReservation",
    "runPaseo",
    "lastJsonObject",
    "launchFastAgent",
    "launchTimedOut",
    "findAgentByLabels",
    "agentIdOf",
    "recordAgent",
    "submissionState",
    "awaitSeatCompletion",
    "LAUNCH_TIMEOUT_MS",
    `${lift(committee, "spawnSeat")}; return spawnSeat;`,
  )(
    () => true,
    async () => { seatReservationsReleased++; },
    () => ["seat=c1"],
    () => "member prompt",
    overrides.assertShellSafe ?? (() => { seatShellGuards++; return { ok: true }; }),
    () => "paseo",
    async () => {},
    () => 60000,
    async () => {},
    async () => {
      ordinarySeatCalls++;
      return { code: 0, out: JSON.stringify({ agentId: "ordinary-agent" }), err: "" };
    },
    TRANSPORT.lastJsonObject,
    async (options, dependencies) => {
      fastSeatCalls++;
      fastSeatLaunch = { options, dependencies };
      return { agentId: "fast-agent", status: "running", provider: options.provider, cwd: options.cwd, title: options.title };
    },
    () => false,
    async () => { throw new Error("fast success must not recover by labels"); },
    (value) => value && value.agentId,
    () => {},
    () => "submitted",
    async () => { throw new Error("submitted evidence must not wait"); },
    60000,
  );
  const spawnSeat = makeSpawnSeat();
  const fastPin = {
    seats: { c1: { provider: "codex", model: "gpt-fast", thinking: "high", mode: "full-access", fast: true } },
    agents: {},
    reservations: {},
  };
  const fastSeatResult = await spawnSeat({
    dir: "D:\\judgement-001",
    judgement: 1,
    round: 1,
    seat: "c1",
    pin: fastPin,
    workspace: "wks-seat",
    timeout: "1m",
    nonce: "nonce",
    labels: ["seat=c1"],
  });
  eq(fastSeatResult.status, "submitted", "fast seat keeps the existing completion result shape");
  eq(fastSeatCalls, 1, "fast seat calls the bridge once");
  eq(ordinarySeatCalls, 0, "fast seat never calls paseo run");
  eq(seatShellGuards, 0, "fast seat does not use the ordinary CLI shell guard");
  check(
    fastSeatLaunch && fastSeatLaunch.options.fast === true && fastSeatLaunch.options.workspace === "wks-seat",
    "fast seat payload carries fast and its existing workspace",
  );
  check(
    fastSeatLaunch && fastSeatLaunch.options.initialPrompt === "member prompt" && fastSeatLaunch.options.labels[0] === "seat=c1",
    "fast seat payload carries the existing prompt and labels",
  );
  eq(fastSeatLaunch && fastSeatLaunch.dependencies.timeoutMs, 60000, "fast seat passes its launch timeout dependency");

  const ordinaryPin = { seats: { c1: { provider: "codex", model: "gpt", fast: false } }, agents: {}, reservations: {} };
  const ordinarySeatResult = await spawnSeat({
    dir: "D:\\judgement-001",
    judgement: 1,
    round: 1,
    seat: "c1",
    pin: ordinaryPin,
    timeout: "1m",
    nonce: "nonce",
    labels: ["seat=c1"],
  });
  eq(ordinarySeatResult.status, "submitted", "fast-off seat keeps the ordinary completion result shape");
  eq(ordinarySeatCalls, 1, "fast-off seat uses paseo run");
  eq(fastSeatCalls, 1, "fast-off seat never touches the bridge");
  eq(seatShellGuards, 1, "fast-off seat uses the ordinary CLI shell guard");

  let fastDriverCalls = 0;
  let ordinaryDriverCalls = 0;
  let driverShellGuards = 0;
  let fastDriverLaunch = null;
  let ordinaryDriverArgs = null;
  // The shipped vector builder, injected rather than stubbed: the guard is handed the argument
  // vector runDriver really constructs, and the equality check below compares what reached the CLI
  // against what that builder returns for the same stage.
  const loopLaunchArgs = new Function(`${lift(loop, "driverLaunchArgs")}; return driverLaunchArgs;`)();
  // Built three times, from one parameter list, so the fast, fast-off and refused stages differ only
  // in the stubs that matter and in nothing else.
  const makeRunDriver = ({ launchFastAgent, runPaseo, assertShellSafe }) =>
    new Function(
      "assertPromptSane",
      "assertShellSafe",
      "driverLaunchArgs",
      "resolvePaseo",
      "staggerSameProvider",
      "parseDuration",
      "launchFastAgent",
      "runPaseo",
      "lastJsonObject",
      "findAgentByLabels",
      "makeProgressWatcher",
      "readAgentState",
      "inspectAgent",
      "sleep",
      "IDLE_GRACE_MS",
      "PERMISSION_GRACE_MS",
      `${lift(loop, "runDriver")}; return runDriver;`,
    )(
      () => ({ ok: true }),
      assertShellSafe ?? (() => { driverShellGuards++; return { ok: true }; }),
      loopLaunchArgs,
      () => "paseo",
      async () => {},
      () => 60000,
      launchFastAgent,
      runPaseo,
      TRANSPORT.lastJsonObject,
      async () => { throw new Error("a successful launch must not recover by labels"); },
      () => ({ sinceChange: () => 0 }),
      () => { throw new Error("completion should see isDone first"); },
      async () => { throw new Error("completion should see isDone first"); },
      async () => { throw new Error("completion should see isDone first"); },
      () => { throw new Error("completion should see isDone first"); },
      30000,
      15000,
    );

  const runDriver = makeRunDriver({
    launchFastAgent: async (options, dependencies) => {
      fastDriverCalls++;
      fastDriverLaunch = { options, dependencies };
      return { agentId: "fast-driver-agent", status: "running", provider: options.provider, cwd: options.cwd, title: options.title };
    },
    runPaseo: async () => {
      ordinaryDriverCalls++;
      throw new Error("fast driver must not use paseo run");
    },
  });
  const fastDriverResult = await runDriver({
    kind: "arbiter",
    prompt: "driver prompt",
    cwd: "D:\\stage",
    labels: ["stage=arbiter"],
    title: "Loop Arbiter",
    timeout: "1m",
    cfg: { provider: "codex", model: "gpt-fast", mode: "full-access", thinking: "high", fast: true },
    isDone: () => true,
  });
  check(fastDriverResult.ok && fastDriverResult.agentId === "fast-driver-agent", "fast loop stage keeps the driver result shape");
  eq(fastDriverCalls, 1, "fast loop stage calls the bridge once");
  eq(ordinaryDriverCalls, 0, "fast loop stage never calls paseo run");
  eq(driverShellGuards, 0, "fast loop stage does not use the ordinary CLI shell guard");
  check(fastDriverLaunch && fastDriverLaunch.options.fast === true, "fast loop stage payload carries fast");
  eq(fastDriverLaunch && fastDriverLaunch.dependencies.timeoutMs, 60000, "fast loop stage passes its launch timeout dependency");

  // The other half of that guard assertion, and the reason it must exist. The seat runner has had
  // both halves since it was written — 0 for fast, 1 for fast-off — while the driver had only the
  // negative one, so `if (false && cfg.fast !== true)` deleted the length and percent checks from
  // every non-fast stage launch with all five suites green. That is the most direct route back to
  // the overflow this branch exists to prevent: the guard would be gone and nothing would say so.
  const ordinaryRunDriver = makeRunDriver({
    // Counts BEFORE it throws. It used to throw without counting, which made
    // `eq(fastDriverCalls, 1, "fast-off loop stage never touches the bridge")` unable to move: no
    // driver mutation could change that number, so it reported OK for a driver that had just been
    // changed to send every stage through the bridge. Proven — mutating `if (cfg.fast === true)` to
    // `if (true)` printed that check as OK while two others failed. The seat runner's
    // identically-worded check was never vacuous because both paths share one counter; this one now
    // does too.
    launchFastAgent: async () => {
      fastDriverCalls++;
      throw new Error("a fast-off driver stage must not use the bridge");
    },
    runPaseo: async (args) => {
      ordinaryDriverCalls++;
      ordinaryDriverArgs = args;
      return { code: 0, out: JSON.stringify({ agentId: "ordinary-driver-agent" }), err: "" };
    },
  });
  const ordinaryDriverResult = await ordinaryRunDriver({
    kind: "arbiter",
    prompt: "driver prompt",
    cwd: "D:\\stage",
    labels: ["stage=arbiter"],
    title: "Loop Arbiter",
    timeout: "1m",
    cfg: { provider: "codex", model: "gpt", mode: "full-access", thinking: "high", fast: false },
    isDone: () => true,
  });
  check(
    ordinaryDriverResult.ok && ordinaryDriverResult.agentId === "ordinary-driver-agent",
    "fast-off loop stage keeps the driver result shape",
  );
  eq(ordinaryDriverCalls, 1, "fast-off loop stage uses paseo run");
  eq(fastDriverCalls, 1, "fast-off loop stage never touches the bridge");
  eq(driverShellGuards, 1, "fast-off loop stage uses the ordinary CLI shell guard");
  // The vector that reached the CLI is the one the lifted builder produces for the same stage. This
  // is what keeps the length section honest from the other end: a second copy of the flags built
  // inside runDriver, or a push after the call, shows up here as an inequality.
  eq(
    JSON.stringify(ordinaryDriverArgs),
    JSON.stringify(loopLaunchArgs({
      cwd: "D:\\stage",
      labels: ["stage=arbiter"],
      title: "Loop Arbiter",
      prompt: "driver prompt",
      cfg: { provider: "codex", model: "gpt", mode: "full-access", thinking: "high", fast: false },
    })),
    "the vector that reached the CLI is exactly what the measured builder returns",
  );

  // ---- the guard's CONSEQUENCE, on all three runners.
  //
  // Every check above this point proves the guard is CALLED. None proved that its answer is obeyed,
  // and the difference is the whole value of the guard: changing the line after the call to
  // `if (false && !safe.ok) return {...}` leaves the call present, leaves SHELL_GUARD_SHAPE matching,
  // and admits every overlong and percent-carrying launch — verified green on all three runners and
  // on all five suites. So each runner is now driven with a guard that REFUSES, and what is asserted
  // is that nothing launched.
  let refusedDriverBridge = 0;
  let refusedDriverPaseo = 0;
  const refusedRunDriver = makeRunDriver({
    assertShellSafe: () => ({ ok: false, reason: "command_line_too_long", detail: "9001 > 6000" }),
    launchFastAgent: async () => { refusedDriverBridge++; return { agentId: "must-not-launch" }; },
    runPaseo: async () => { refusedDriverPaseo++; return { code: 0, out: JSON.stringify({ agentId: "must-not-launch" }), err: "" }; },
  });
  const refusedDriverResult = await refusedRunDriver({
    kind: "arbiter",
    prompt: "driver prompt",
    cwd: "D:\\stage",
    labels: ["stage=arbiter"],
    title: "Loop Arbiter",
    timeout: "1m",
    cfg: { provider: "codex", model: "gpt", mode: "full-access", thinking: "high", fast: false },
    isDone: () => true,
  });
  eq(refusedDriverResult.ok, false, "a refused vector fails the loop stage");
  eq(refusedDriverResult.reason, "command_line_too_long", "  under the guard's own reason");
  eq(refusedDriverResult.detail, "9001 > 6000", "  carrying the guard's own detail");
  eq(refusedDriverPaseo, 0, "  and the loop stage never reaches paseo run");
  eq(refusedDriverBridge, 0, "  nor the fast bridge");

  const seatReleasesBefore = seatReservationsReleased;
  const refusedSpawnSeat = makeSpawnSeat({
    assertShellSafe: () => ({ ok: false, reason: "argument_contains_percent", detail: "%TEMP%" }),
  });
  const refusedSeatResult = await refusedSpawnSeat({
    dir: "D:\\judgement-001",
    judgement: 1,
    round: 1,
    seat: "c1",
    pin: { seats: { c1: { provider: "codex", model: "gpt", fast: false } }, agents: {}, reservations: {} },
    timeout: "1m",
    nonce: "nonce",
    labels: ["seat=c1"],
  });
  eq(refusedSeatResult.status, "argument_contains_percent", "a refused vector fails the seat under the guard's reason");
  eq(refusedSeatResult.detail, "%TEMP%", "  carrying the guard's own detail");
  eq(ordinarySeatCalls, 1, "  and the seat never reaches paseo run");
  eq(fastSeatCalls, 1, "  nor the fast bridge");
  eq(
    seatReservationsReleased - seatReleasesBefore,
    1,
    "  and the reservation it took is released rather than left held until it expires",
  );

  // The role runner's half of the same asymmetry, which was never asserted at all — neither
  // direction. modeRun is a 400-line CLI body that cannot be lifted and driven the way spawnSeat and
  // runDriver can, so its guard is lifted as a BLOCK instead — the shipped `if (fast !== true) {…}`
  // text, walked by braces — and executed with stubs. That is weaker than driving the whole runner,
  // since the block runs outside its own function, but it asks the question the structural regex
  // below cannot: does the runner DO anything with the answer. A body changed to
  // `if (false && !safe.ok) return {...}` stops returning, and these checks fail.
  const roleGuard = new Function(
    "fast",
    "args",
    "o",
    "assertShellSafe",
    "resolvePaseo",
    "withReworkWarning",
    `${liftBlock(orchestration, /if \(fast !== true\) \{/)}\nreturn null;`,
  );
  const roleArgs = ["run", "--provider", "codex", "--json", "role prompt"];
  const roleOptions = { role: "implementer", task: "t001" };
  let roleGuardCalls = 0;
  const roleRefusal = roleGuard(
    false,
    roleArgs,
    roleOptions,
    () => { roleGuardCalls++; return { ok: false, reason: "command_line_too_long", detail: "9001 > 6000" }; },
    () => "paseo",
    (value) => value,
  );
  eq(roleGuardCalls, 1, "the role runner asks the guard on a fast-off launch");
  check(roleRefusal !== null, "a refused vector stops the role launch instead of falling through to it");
  eq(roleRefusal && roleRefusal.reason, "command_line_too_long", "  under the guard's own reason");
  eq(roleRefusal && roleRefusal.result, "failure", "  as a named failure result");
  eq(roleRefusal && roleRefusal.task, "t001", "  naming the task it refused");
  eq(
    roleGuard(false, roleArgs, roleOptions, () => ({ ok: true }), () => "paseo", (value) => value),
    null,
    "an accepted vector falls through to the launch",
  );
  eq(
    roleGuard(true, roleArgs, roleOptions, () => { throw new Error("a fast role must not use the CLI shell guard"); }, () => "paseo", (value) => value),
    null,
    "and a fast role never asks the CLI guard at all",
  );

  // The shape check stays, alongside the three consequence checks above rather than instead of them.
  // It catches a different mutation: `if (false && fast !== true)` moves the guard's HEAD, which the
  // consequence checks would not see because they call the block with `fast` already false. All
  // three runners are checked with the one shape so none can drift alone again.
  const SHELL_GUARD_SHAPE =
    /if \((?:cfg\.)?fast !== true\) \{\s*(?:\/\/[^\n]*\n\s*)*const safe = assertShellSafe\(resolvePaseo\(\), args\);/;
  check(SHELL_GUARD_SHAPE.test(committee), "the seat runner guards every non-fast seat launch with the shared shell guard");
  check(SHELL_GUARD_SHAPE.test(orchestration), "the role runner guards every non-fast role launch with the shared shell guard");
  check(SHELL_GUARD_SHAPE.test(loop), "the loop driver guards every non-fast stage launch with the shared shell guard");

  check(loop.includes("fast: false"), "loop fallback slots explicitly default fast off");
  check(loop.includes("function loopConfigFastError"), "loop has a post-merge fast validator");
  check(loop.includes("launchFastAgent"), "loop driver fast stages use the bridge");
  check(loop.includes("const fastError = loopConfigFastError(cfg)"), "loop validates fast at production runChain entry");
  check(loop.includes("fail(fastError.reason, fastError.message)"), "loop validates fast before detach");

  const loopConfigFastError = new Function(
    "assertFastMode",
    `${lift(loop, "loopConfigFastError")}; return loopConfigFastError;`,
  )(TRANSPORT.assertFastMode);
  eq(
    loopConfigFastError({ arbiter: { fast: false }, orchestrator: { fast: undefined } }),
    null,
    "merged loop config accepts false and absent fast",
  );
  for (const value of badValues) {
    const error = loopConfigFastError({ arbiter: { fast: value }, orchestrator: { fast: false } });
    eq(error && error.reason, "loop_config_fast_invalid", `loop rejects ${JSON.stringify(value)} by name`);
  }

  const committeePrompt = new Function(`${lift(committee, "memberPrompt")}; return memberPrompt;`)();
  check(!/\bfast\b/i.test(committeePrompt("D:\\j", 1, "c1")), "member prompt has no fast setting");

  const disclosureDir = path.join(os.tmpdir(), `runner-test-fast-disclosure-${process.pid}`);
  rmSync(disclosureDir, { recursive: true, force: true });
  mkdirSync(disclosureDir, { recursive: true });
  writeFileSync(path.join(disclosureDir, "j001-verdict.md"), "# Verdict\n");
  const modeDisclose = new Function(
    "SEATS",
    "loadOrCreatePin",
    "existsSync",
    "path",
    "appendFileSync",
    "savePin",
    `${lift(committee, "modeDisclose")}; return modeDisclose;`,
  )(
    ["c1", "c2"],
    () => ({
      disclosed: false,
      seats: {
        c1: { provider: "claude", model: "opus", thinking: "high", fast: true },
        c2: { provider: "codex", model: "luna", thinking: "high" },
      },
    }),
    existsSync,
    path,
    appendFileSync,
    () => {},
  );
  const disclosure = modeDisclose({ dir: disclosureDir, judgement: 1 });
  const disclosureText = readFileSync(path.join(disclosureDir, disclosure.file), "utf8");
  check(disclosureText.includes("fast on") && disclosureText.includes("fast off"), "disclosure records enabled and legacy/off fast states");
  check(!/\"fast\"\s*:/.test(disclosureText), "disclosure does not add a fast config field");
  rmSync(disclosureDir, { recursive: true, force: true });

  // The repository keeps example configs under committee/config/; a deployed home flattens them
  // to ~/.committee/ per the DEPLOY.md map. Resolve whichever layout this suite is running in.
  const examplePath = (name) => {
    const repoShape = path.join(TEST_ROOTS.committeeHome, "config", name);
    return existsSync(repoShape) ? repoShape : path.join(TEST_ROOTS.committeeHome, name);
  };
  const rolesExample = JSON.parse(readFileSync(examplePath("roles.example.json"), "utf8"));
  const seatsExample = JSON.parse(readFileSync(examplePath("seats.example.json"), "utf8"));
  check(!Object.prototype.hasOwnProperty.call(rolesExample.finder, "fast"), "roles example keeps fast absent under Option A");
  check(!Object.prototype.hasOwnProperty.call(rolesExample.reviewer, "independentFast"), "roles example keeps independentFast absent under Option A");
  check(!Object.prototype.hasOwnProperty.call(seatsExample.c1, "fast"), "seats example keeps fast absent under Option A");
  for (const [name, comment] of [["roles", rolesExample.$comment], ["seats", seatsExample.$comment]]) {
    check(/fast/.test(comment) && /independentFast/.test(comment), `${name} example documents both fast keys`);
    check(/boolean.*(?:not string|not a string)/i.test(comment), `${name} example documents boolean rather than string`);
    check(/absent means off/i.test(comment), `${name} example documents absent-means-off`);
    check(/pin freezes fast/i.test(comment), `${name} example documents pin freezing`);
    check(/refused by name/i.test(comment), `${name} example documents named non-boolean refusal`);
  }

  // Exercise the three actual entry boundaries with temporary configs. Each child exits at its
  // config validator, before the code that resolves or invokes Paseo. This keeps the test agent-free.
  const root = path.join(os.tmpdir(), `runner-test-fast-config-${process.pid}-${Date.now()}`);
  const judgementDir = path.join(root, "judgement");
  const runDir = path.join(root, "run");
  const problem = path.join(root, "problem.md");
  const loopRepo = path.join(root, "repo");
  const seatsFile = path.join(root, "seats.json");
  const rolesFile = path.join(root, "roles.json");
  const loopHome = path.join(root, "loop-home");
  try {
    mkdirSync(judgementDir, { recursive: true });
    mkdirSync(path.join(runDir, "tasks", "t001"), { recursive: true });
    mkdirSync(loopRepo, { recursive: true });
    mkdirSync(path.join(loopHome, "lib"), { recursive: true });
    writeFileSync(path.join(runDir, "tasks", "t001", "brief.md"), "# Brief\n");
    writeFileSync(problem, "# Problem\n");
    for (const file of ["paseo-transport.mjs", "paseo-fast-launch.mjs", "fast-launch-protocol.mjs"]) {
      copyFileSync(path.join(TEST_ROOTS.committeeHome, "lib", file), path.join(loopHome, "lib", file));
    }

    const child = (file, args, extraEnv) => spawnSync(
      process.execPath,
      [file, ...args],
      { cwd: TEST_ROOTS.tests, encoding: "utf8", env: { ...process.env, ...extraEnv } },
    );
    const childReason = (result) => {
      try {
        return JSON.parse(result.stdout.trim()).reason;
      } catch {
        return null;
      }
    };

    for (const value of badValues) {
      writeFileSync(
        seatsFile,
        JSON.stringify({ c1: { provider: "codex", fast: value }, c2: { provider: "claude" } }),
      );
      const result = child(
        TEST_ROOTS.committeeRunner,
        ["--dir", judgementDir, "--judgement", "1", "--round", "1"],
        { COMMITTEE_HOME: TEST_ROOTS.committeeHome, COMMITTEE_SEATS: seatsFile },
      );
      eq(childReason(result), "seats_config_invalid", `committee rejects ${JSON.stringify(value)} before spawn`);
      eq(result.status, 1, `committee ${JSON.stringify(value)} exits before spawn`);
    }

    for (const value of badValues) {
      writeFileSync(
        rolesFile,
        JSON.stringify({
          finder: { provider: "codex", fast: value },
          implementer: { provider: "claude" },
          reviewer: { provider: "codex" },
        }),
      );
      const result = child(
        TEST_ROOTS.orchestrationRunner,
        ["--dir", runDir, "--run", "1", "--role", "finder", "--task", "t001", "--brief", "tasks/t001/brief.md"],
        { COMMITTEE_HOME: TEST_ROOTS.committeeHome, ORCHESTRATION_ROLES: rolesFile },
      );
      eq(childReason(result), "roles_config_invalid", `orchestration rejects ${JSON.stringify(value)} before spawn`);
      eq(result.status, 1, `orchestration ${JSON.stringify(value)} exits before spawn`);
    }

    writeFileSync(
      rolesFile,
      JSON.stringify({ finder: { provider: "codex" }, implementer: { provider: "claude" }, reviewer: { provider: "codex", independentFast: "false" } }),
    );
    const independentInvalid = child(
      TEST_ROOTS.orchestrationRunner,
      ["--dir", runDir, "--run", "1", "--role", "finder", "--task", "t001", "--brief", "tasks/t001/brief.md"],
      { COMMITTEE_HOME: TEST_ROOTS.committeeHome, ORCHESTRATION_ROLES: rolesFile },
    );
    eq(childReason(independentInvalid), "roles_config_invalid", "orchestration validates independentFast at the same boundary");

    for (const value of badValues) {
      writeFileSync(
        path.join(loopHome, "loop.json"),
        JSON.stringify({
          arbiter: { provider: "claude", model: "opus", thinking: "high", mode: "bypassPermissions", fast: value },
          orchestrator: { provider: "claude", model: "opus", thinking: "high", mode: "bypassPermissions" },
        }),
      );
      const result = child(
        TEST_ROOTS.driver,
        ["--problem", problem, "--repo", loopRepo],
        { COMMITTEE_HOME: loopHome },
      );
      eq(childReason(result), "loop_config_fast_invalid", `loop rejects ${JSON.stringify(value)} after fallback merge`);
      eq(result.status, 1, `loop ${JSON.stringify(value)} exits before stage spawn`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- loop: idle stages with live nested work

section("loop — an idle stage with live nested work is not dead");
{
  const s = src("arbiter-loop/loop-run.mjs");
  const driverBody = lift(s, "runDriver");
  check(
    /anyInnerAgentAlive\(innerLabels\)/.test(driverBody),
    "runDriver consults the nested-agent probe before failing an idle, quiet stage",
  );
  check(
    /IDLE_GRACE_MS \+ INNER_DEAD_EXTRA_MS/.test(driverBody),
    "  and a dead probe answer waits an extra margin beyond the runner's own idle grace",
  );
  check(
    /innerLabels: \[`repo=\$\{project\}`, `judgement=\$\{jidOf\(jn\)\}`\]/.test(s),
    "the arbiter stage probes members by the seat runner's repo/judgement labels",
  );
  check(
    /innerLabels: \[`project=\$\{project\}`, `run=r\$\{String\(rn\)\.padStart\(3, "0"\)\}`\]/.test(s),
    "the orchestrator stage probes roles by the role runner's project/run labels",
  );

  // The probe's three answers, against captured `paseo ls --json` output rather than invented
  // shapes: running rows are live, an empty listing is not, and an unanswerable listing is
  // unknown — which the driver must treat as live, never as dead.
  const lsTwo = readFileSync(path.join(TEST_ROOTS.tests, "fixtures-paseo", "ls-two.json"), "utf8");
  const lsEmpty = readFileSync(path.join(TEST_ROOTS.tests, "fixtures-paseo", "ls-empty.json"), "utf8");
  const probe = (out, code = 0) =>
    DRIVER.anyInnerAgentAlive(["project=Fixture", "run=r001"], {
      run: async () => ({ code, out, err: "" }),
    });
  eq(await probe(lsTwo), true, "running agents in the listing read as live");
  eq(await probe(lsEmpty), false, "an empty listing reads as nothing live");
  eq(await probe("", 1), null, "a failed listing reads as unknown, never as dead");
  eq(await probe("not json"), null, "an unparsable listing reads as unknown");
  eq(
    await probe(JSON.stringify([{ id: "x", status: "idle" }, { id: "y", status: "closed" }])),
    false,
    "idle or closed nested agents alone do not count as live",
  );
  eq(
    await DRIVER.anyInnerAgentAlive([], { run: async () => ({ code: 0, out: lsEmpty, err: "" }) }),
    null,
    "no labels means the question cannot be asked, which is unknown",
  );
  {
    let sentArgs = null;
    await DRIVER.anyInnerAgentAlive(["repo=Fixture", "judgement=j001"], {
      run: async (args) => {
        sentArgs = args;
        return { code: 0, out: lsEmpty, err: "" };
      },
    });
    check(
      Array.isArray(sentArgs) &&
        sentArgs[0] === "ls" &&
        sentArgs.includes("-g") &&
        sentArgs.includes("--json") &&
        sentArgs.join(" ").includes("--label repo=Fixture") &&
        sentArgs.join(" ").includes("--label judgement=j001"),
      "the probe is a global, label-ANDed, json listing",
      JSON.stringify(sentArgs),
    );
  }
}

console.log(`\n${failures === 0 ? `all ${checks} runner checks passed` : `${failures} of ${checks} check(s) failed`}`);
process.exit(failures === 0 ? 0 : 1);
