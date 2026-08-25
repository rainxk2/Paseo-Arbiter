// Unit tests for the pure logic inside the three runners — the parts that decide what a worker is
// told and how its result is read, without spawning anything.
//
// These functions are not exported (the runners are CLI entry points), so each is lifted out of the
// source by name and evaluated. That is deliberate: it tests the shipped text rather than a copy,
// so a change to the runner is a change to what is tested here.

import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { TEST_ROOTS } from "./test-roots.mjs";

const SKILLS = TEST_ROOTS.skills;
const src = (p) => readFileSync(path.join(SKILLS, p), "utf8");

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

console.log(`\n${failures === 0 ? `all ${checks} runner checks passed` : `${failures} of ${checks} check(s) failed`}`);
process.exit(failures === 0 ? 0 : 1);
