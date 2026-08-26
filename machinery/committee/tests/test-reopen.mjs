// Does an escalation actually reopen a judgement?
//
// The live chains never answered this: the committee settled every question it was given, so no
// orchestrator ever had cause to escalate. That is the system working, but it leaves the reopen
// path — the whole point of a loop rather than a pipeline — unexercised.
//
// This drives the real `runChain` with stubbed stages. Everything the driver decides is the
// production code path: which stage runs next, whether a question is a repeat, what seeds the next
// judgement, when to stop. Only the two agent spawns are replaced, by stubs that write the same
// terminal files a real agent would.

import { mkdirSync, writeFileSync, rmSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import os from "node:os";
import { pathToFileURL, TEST_ROOTS } from "./test-roots.mjs";
// Set before the driver is imported: it reads COMMITTEE_DOCS when it resolves where judgements and
// runs live. Without this the suite wrote its stubs into the user's own judgement directory, where
// they sat next to real work in the chain listing and would have collided with a project of the
// same name. A test that drives production code has to be told where to put its output.
const docs = path.join(os.tmpdir(), "committee-test-docs");
process.env.COMMITTEE_DOCS = docs;

const { runChain } = await import(pathToFileURL(TEST_ROOTS.driver).href);

const PROJECT = "ReopenTest";
const judgeRoot = path.join(docs, "Committee", PROJECT);
const runRoot = path.join(docs, "Orchestration", PROJECT);
const tmp = path.join(os.tmpdir(), "reopen-fixture");

let failures = 0;
const check = (ok, label, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "OK  " : "FAIL"}  ${label}${detail ? `  — ${detail}` : ""}`);
};

function reset() {
  for (const d of [judgeRoot, runRoot, tmp]) rmSync(d, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  writeFileSync(path.join(tmp, "problem.md"), "# Problem\n\nA stub problem.\n");
}

const pad3 = (n) => String(n).padStart(3, "0");

function makeAdoptionFixture(options = {}) {
  const n = options.n ?? 7;
  const terminalN = options.terminalN ?? n;
  const terminalKind = options.terminalKind ?? "verdict";
  const dir = path.join(judgeRoot, "judgement-" + pad3(n));
  mkdirSync(dir, { recursive: true });
  for (const sibling of options.siblings ?? []) {
    mkdirSync(path.join(judgeRoot, typeof sibling === "number" ? "judgement-" + pad3(sibling) : sibling), { recursive: true });
  }

  const terminalFile = "j" + pad3(terminalN) + "-" + terminalKind + ".md";
  const terminalPath = path.join(dir, terminalFile);
  writeFileSync(terminalPath, options.terminalText ?? "# Verdict\n\nstatus: converged\n\nAdopt me.\n");
  for (const extra of options.extraTerminals ?? []) {
    writeFileSync(path.join(dir, extra.file), extra.text ?? "# Extra terminal\n");
  }

  const markerNonce = options.markerNonce ?? "nonce-" + pad3(n);
  const intentNonce = options.intentNonce ?? markerNonce;
  const intentProject = options.intentProject ?? PROJECT;
  const projectLine = options.projectLine ?? "Project: " + intentProject;
  const intentLines = [projectLine];
  if (options.includeNonce !== false) intentLines.push("Nonce: " + intentNonce);
  writeFileSync(path.join(dir, "adoption-intent.md"), intentLines.join("\n") + "\n");

  if (options.marker !== false) {
    writeFileSync(
      path.join(dir, "j" + pad3(n) + "-ready.json"),
      JSON.stringify({
        judgementNumber: options.markerNumber ?? n,
        terminalFilename: terminalFile,
        terminalSha256: options.markerHash ?? createHash("sha256").update(readFileSync(terminalPath)).digest("hex"),
        intentNonce: markerNonce,
      }),
    );
  }
  return { dir, n, terminalFile, terminalPath, markerNonce };
}

function makeAdoptionStages(fixture, options = {}) {
  const seen = [];
  const fence = String.fromCharCode(96).repeat(3);
  const runStage = async ({ kind, prompt, cwd }) => {
    seen.push({ kind, prompt, cwd });
    if (kind !== "orchestrator") throw new Error("adoption fixture must not spawn an arbiter");
    if (options.writeSourceVerdict !== false) {
      writeFileSync(path.join(cwd, "source-verdict.md"), "adopted " + fixture.dir + " " + fixture.terminalFile + "\n");
    }
    const outcome = options.outcome ?? "shipped";
    writeFileSync(path.join(cwd, "outcome.md"), "# Outcome\n\nstatus: " + outcome + "\n");
    if (outcome === "escalated") {
      writeFileSync(path.join(cwd, "escalation-001.md"), "# Escalation\n\n## Question\n\n" + (options.question ?? "Should adoption count as the first iteration?\n"));
    }
    if (options.includeLeftovers !== false) {
      const tasks = Array.from({ length: options.leftovers ?? 0 }, (_, i) => ({ task: "t00" + (i + 1) }));
      writeFileSync(
        path.join(cwd, "outcome.md"),
        "# Outcome\n\nstatus: " + outcome + "\n\n## Leftovers\n\n" + fence + "json\n" +
          JSON.stringify({ tasks }) + "\n" + fence + "\n",
      );
    }
    return { ok: true, agentId: "stub-" + kind + "-" + seen.length };
  };
  return { runStage, seen };
}

const ESCALATION_A =
  "## Question\n\nShould the retry budget live in the scheduler or in each worker, given that " +
  "workers cannot observe each other's attempts?\n";
const ESCALATION_B =
  "## Question\n\nShould the cache be invalidated on write or expire on a timer, given that " +
  "readers tolerate a stale entry for one minute?\n";

// Records what the driver asked of each stage, so the test can assert on the seed rather than only
// on the final status.
function makeStages(script) {
  const seen = [];
  let judgement = 0;
  let run = 0;
  const runStage = async ({ kind, prompt, cwd }) => {
    seen.push({ kind, cwd, prompt });
    if (kind === "arbiter") {
      judgement += 1;
      const jid = `j${String(judgement).padStart(3, "0")}`;
      const terminalFile = `${jid}-verdict.md`;
      const terminalPath = path.join(cwd, terminalFile);
      writeFileSync(terminalPath, `# Verdict\n\nstatus: converged\n\nStub.\n`);
      writeFileSync(path.join(cwd, `${jid}-ready.json`), JSON.stringify({ judgementNumber: judgement, terminalFilename: terminalFile, terminalSha256: createHash("sha256").update(readFileSync(terminalPath)).digest("hex"), intentNonce: `stub-${jid}` }));
    } else {
      run += 1;
      const step = script[run - 1] || { outcome: "shipped" };
      if (step.outcome === "escalated") {
        writeFileSync(path.join(cwd, "escalation-001.md"), `# Escalation\n\n${step.question}`);
      }
      writeFileSync(path.join(cwd, "outcome.md"), `# Outcome\n\nstatus: ${step.outcome}\n`);
      // Lets a case change the world between one run and the next — the caller editing or deleting
      // the plan file while the chain is still running is the whole of defects 1 and 2.
      if (typeof step.after === "function") step.after();
    }
    return { ok: true, agentId: `stub-${kind}-${seen.length}` };
  };
  return { runStage, seen };
}

async function scenario(name, script, maxJudgements = 3) {
  reset();
  const { runStage, seen } = makeStages(script);
  const out = await runChain(
    {
      problem: path.join(tmp, "problem.md"),
      repo: tmp,
      project: PROJECT,
      maxJudgements,
      judgementTimeout: "1m",
      runTimeout: "1m",
    },
    { runStage },
  );
  console.log(`\n--- ${name}: ${out.status} (${out.message})`);
  return { out, seen };
}

const PLAN_TEXT = "# Plan\n\nMove the retry budget into the scheduler and delete the per-worker copy.\n";

// A plan chain uses the same stage stubs as any other: the point of the entrance is that everything
// after iteration 1 is the ordinary driver, so the stubs must not know which entrance was used.
async function planScenario(name, script, maxJudgements = 3) {
  reset();
  const planFile = path.join(tmp, "plan.md");
  writeFileSync(planFile, PLAN_TEXT);
  const { runStage, seen } = makeStages(script);
  const out = await runChain(
    {
      fromPlan: planFile,
      repo: tmp,
      project: PROJECT,
      maxJudgements,
      judgementTimeout: "1m",
      runTimeout: "1m",
    },
    { runStage },
  );
  console.log(`\n--- ${name}: ${out.status} (${out.message})`);
  return { out, seen, planFile };
}

// `reset()` empties the fixture directory, so anything the case needs on disk is written by
// `prepare` afterwards rather than before the call.
async function expectPlanRefusal(name, fromPlan, reason, extra = {}, prepare = null) {
  reset();
  if (prepare) prepare();
  const { runStage, seen } = makeStages([{ outcome: "shipped" }]);
  const out = await runChain(
    { fromPlan, repo: tmp, project: PROJECT, maxJudgements: 1, judgementTimeout: "1m", runTimeout: "1m", ...extra },
    { runStage },
  );
  check(out.reason === reason, name, JSON.stringify(out));
  check(seen.length === 0, `${name}: the refusal spawns nothing`, JSON.stringify(seen.map((s) => s.kind)));
}

async function adoptionAttempt(fixtureOptions = {}, request = {}) {
  reset();
  const fixture = makeAdoptionFixture(fixtureOptions);
  const stages = makeAdoptionStages(fixture, request.stage ?? {});
  const input = {
    problem: path.join(tmp, "problem.md"),
    repo: tmp,
    maxJudgements: request.maxJudgements ?? 1,
    fromJudgement: fixture.dir,
  };
  if (request.project !== undefined) input.project = request.project;
  const out = await runChain(input, { runStage: stages.runStage });
  return { out, fixture, stages };
}

async function expectAdoptionRefusal(name, fixtureOptions, reason, request = {}) {
  const { out } = await adoptionAttempt(fixtureOptions, request);
  check(out.reason === reason, name, JSON.stringify(out));
  return out;
}

// 1. A finalized judgement can be adopted as iteration one without opening another judgement.
{
  reset();
  const fixture = makeAdoptionFixture({ n: 7 });
  const before = readdirSync(judgeRoot).filter((name) => /^judgement-\d{3}$/.test(name)).sort();
  const stages = makeAdoptionStages(fixture, { leftovers: 2 });
  const out = await runChain(
    {
      problem: path.join(tmp, "problem.md"),
      repo: tmp,
      project: PROJECT,
      maxJudgements: 1,
      fromJudgement: fixture.dir,
    },
    { runStage: stages.runStage },
  );
  const after = readdirSync(judgeRoot).filter((name) => /^judgement-\d{3}$/.test(name)).sort();
  check(out.status === "shipped", "adoption happy path ships", JSON.stringify(out));
  check(JSON.stringify(before) === JSON.stringify(after), "adoption opens no new judgement directory");
  check(stages.seen.filter((stage) => stage.kind === "arbiter").length === 0, "adoption does not spawn an arbiter");
  check(
    stages.seen.length === 1 && stages.seen[0].kind === "orchestrator" && stages.seen[0].prompt.includes(fixture.terminalPath),
    "the orchestrator receives the adopted verdict path",
  );
  check(/2 leftover\(s\)/.test(out.message), "the shipped finish message names the leftover count", out.message);
}

// 2. Adoption consumes one iteration of the cap.
{
  const { out, stages } = await adoptionAttempt({}, { maxJudgements: 1, stage: { outcome: "escalated" } });
  check(out.status === "stopped" && /cap/.test(out.message), "adoption counts as the first capped iteration", out.message);
  check(stages.seen.filter((stage) => stage.kind === "arbiter").length === 0, "the cap test still opens no arbiter");
}

// 3. The complete adoption refusal matrix.
await expectAdoptionRefusal("missing ready marker is refused", { marker: false }, "adopted_judgement_marker_missing");
await expectAdoptionRefusal("marker number mismatch is refused", { markerNumber: 8 }, "adopted_judgement_number_mismatch");
await expectAdoptionRefusal("terminal number mismatch is refused", { terminalN: 8 }, "adopted_judgement_number_mismatch");
await expectAdoptionRefusal("terminal hash mismatch is refused", { markerHash: "0".repeat(64) }, "adopted_judgement_hash_mismatch");
await expectAdoptionRefusal("a non-highest judgement is refused", { siblings: [8] }, "adopted_judgement_not_highest");
await expectAdoptionRefusal(
  "multiple terminals are refused",
  { extraTerminals: [{ file: "j007-error.md" }] },
  "adopted_judgement_multiple_terminals",
);
await expectAdoptionRefusal("explicit project mismatch is refused", {}, "adoption_project_mismatch", { project: "OtherProject" });
await expectAdoptionRefusal("intent project mismatch is refused", { intentProject: "OtherProject" }, "adoption_intent_mismatch");
await expectAdoptionRefusal("capitalized nonce mismatch is refused", { intentNonce: "wrong-nonce" }, "adoption_intent_mismatch");
await expectAdoptionRefusal("missing nonce fails closed", { includeNonce: false }, "adoption_intent_nonce_unreadable");

{
  const { out, stages } = await adoptionAttempt({ projectLine: "- **project:** " + PROJECT }, { stage: { leftovers: 0 } });
  check(out.status === "shipped", "markdown project field parses during adoption", JSON.stringify(out));
  check(stages.seen.filter((stage) => stage.kind === "arbiter").length === 0, "parsed project adoption skips the arbiter");
}

// 4. A second adoption after a run has referenced the verdict is refused.
{
  reset();
  const fixture = makeAdoptionFixture();
  const stages = makeAdoptionStages(fixture);
  const input = {
    problem: path.join(tmp, "problem.md"),
    repo: tmp,
    project: PROJECT,
    maxJudgements: 1,
    fromJudgement: fixture.dir,
  };
  const first = await runChain(input, { runStage: stages.runStage });
  const second = await runChain(input, { runStage: stages.runStage });
  check(first.status === "shipped", "the first adoption run completes before the duplicate check");
  check(second.reason === "adopted_judgement_already_used", "second adoption is refused after a run exists", JSON.stringify(second));
  check(stages.seen.length === 1, "the refused second adoption does not spawn another orchestrator");
}

// 5. A terminal without its marker fails on the fast path, without entering the 30-second recovery grace.
{
  reset();
  const seen = [];
  const runStage = async ({ kind, cwd }) => {
    seen.push(kind);
    if (kind === "arbiter") {
      writeFileSync(path.join(cwd, "j001-verdict.md"), "# Verdict\n\nstatus: converged\n");
    }
    return { ok: true, agentId: "stub-" + kind };
  };
  const started = Date.now();
  const out = await runChain(
    {
      problem: path.join(tmp, "problem.md"),
      repo: tmp,
      project: PROJECT,
      maxJudgements: 1,
      judgementTimeout: "1m",
      runTimeout: "1m",
    },
    { runStage },
  );
  const elapsed = Date.now() - started;
  check(out.status === "failed" && out.reason === "adopted_judgement_marker_missing", "marker omission fails the readiness gate", JSON.stringify(out));
  check(elapsed < 5000, "fast-path marker omission returns without recovery grace", elapsed + "ms");
  check(JSON.stringify(seen) === JSON.stringify(["arbiter"]), "readiness failure does not start orchestration");
}

// 6. Older shipped outcomes without the new block warn but remain shipped.
{
  const { out } = await scenario("shipped outcome without leftovers", [{ outcome: "shipped" }], 1);
  const chainLog = readFileSync(out.chainLog, "utf8");
  check(out.status === "shipped", "missing leftovers does not fail an older shipped outcome");
  check(/leftover count unavailable/.test(out.message), "missing leftovers is visible in the finish message", out.message);
  check(/warning: run 1 shipped without a readable ## Leftovers block/.test(chainLog), "missing leftovers is logged as a warning");
}

// 1. An escalation with a new question reopens the judgement.
{
  const { out, seen } = await scenario("escalation reopens", [
    { outcome: "escalated", question: ESCALATION_A },
    { outcome: "shipped" },
  ]);
  const arbiters = seen.filter((s) => s.kind === "arbiter");
  check(arbiters.length === 2, "a second judgement opened", `${arbiters.length} arbiter stage(s)`);
  check(
    arbiters.length > 1 && /escalation-001\.md/.test(arbiters[1].prompt),
    "the second arbiter was seeded with the escalation file",
  );
  check(
    arbiters.length > 1 && /Write your own D1 from it/.test(arbiters[1].prompt),
    "and told to write its own D1 rather than copy it",
  );
  check(out.status === "shipped", "the reopened chain then shipped", out.status);
  check(
    out.links.map((l) => `${l.kind}:${l.outcome}`).join(" ") ===
      "judgement:verdict run:escalated judgement:verdict run:shipped",
    "the chain records both judgements and both runs",
    out.links.map((l) => `${l.kind}:${l.outcome}`).join(" "),
  );
}

// 2. Escalating the same question twice does not reopen: the brake fires.
{
  const { out, seen } = await scenario("repeat question refused", [
    { outcome: "escalated", question: ESCALATION_A },
    { outcome: "escalated", question: ESCALATION_A.replace("Should the retry budget live in", "Where should the retry budget live —") },
  ]);
  const arbiters = seen.filter((s) => s.kind === "arbiter").length;
  check(arbiters === 2, "the first escalation reopened once", `${arbiters} arbiter stage(s)`);
  check(out.status === "stopped", "the repeat stopped the chain", out.status);
  check(
    /already answered/.test(out.message),
    "and said why",
    out.message,
  );
}

// 3. A different question is allowed to reopen again.
{
  const { seen } = await scenario("second distinct question reopens", [
    { outcome: "escalated", question: ESCALATION_A },
    { outcome: "escalated", question: ESCALATION_B },
    { outcome: "shipped" },
  ]);
  const arbiters = seen.filter((s) => s.kind === "arbiter").length;
  check(arbiters === 3, "three judgements opened", `${arbiters}`);
}

// 4. The judgement cap stops an otherwise endless chain.
{
  const { out, seen } = await scenario(
    "judgement cap",
    [
      { outcome: "escalated", question: ESCALATION_A },
      { outcome: "escalated", question: ESCALATION_B },
    ],
    2,
  );
  const arbiters = seen.filter((s) => s.kind === "arbiter").length;
  check(arbiters === 2, "stopped at the cap", `${arbiters} judgement(s)`);
  check(out.status === "stopped" && /cap/.test(out.message), "and reported the cap", out.message);
}

// 5. The chain log records the reopen, for a human reading afterwards.
{
  await scenario("chain log", [{ outcome: "escalated", question: ESCALATION_A }, { outcome: "shipped" }]);
  const logs = existsSync(judgeRoot)
    ? (await import("node:fs")).readdirSync(judgeRoot).filter((f) => f.startsWith("chain-"))
    : [];
  const text = logs.length ? readFileSync(path.join(judgeRoot, logs[0]), "utf8") : "";
  check(/escalated:/.test(text), "the log names the escalated question");
  check(/judgement j002 opened/.test(text), "and records the second judgement opening");
}

// ---------------------------------------------------------------- starting from a plan

// 6. A plan start ships without ever opening a judgement.
{
  const { out, seen, planFile } = await planScenario("plan start ships", [{ outcome: "shipped" }], 1);
  const judgements = readdirSync(judgeRoot).filter((name) => /^judgement-\d{3}$/.test(name));
  const rdir = path.join(runRoot, "run-001");
  const copy = path.join(rdir, "source-plan.md");
  check(out.status === "shipped", "a plan start ships", JSON.stringify(out));
  check(judgements.length === 0, "a plan start opens no judgement directory", JSON.stringify(judgements));
  check(
    seen.length === 1 && seen[0].kind === "orchestrator",
    "a plan start spawns exactly one stage, and it is the orchestrator",
    JSON.stringify(seen.map((s) => s.kind)),
  );
  check(existsSync(copy) && readFileSync(copy, "utf8") === PLAN_TEXT, "the driver copies the plan to source-plan.md itself");
  check(
    seen[0].prompt.includes(copy) && !seen[0].prompt.includes("source-verdict.md"),
    "the orchestrator is pointed at source-plan.md and never at a verdict",
  );
  // The exact failure a null verdict would produce at launch, hours into an unattended chain.
  check(!/\bundefined\b|\bNaN\b/.test(seen[0].prompt), "a missing verdict never reaches the prompt as text");
  check(
    out.links.map((l) => `${l.kind}:${l.outcome}`).join(" ") === "plan:no-verdict run:shipped",
    "the outcome record says the chain had no verdict",
    out.links.map((l) => `${l.kind}:${l.outcome}`).join(" "),
  );
  check(out.links[0].file === planFile && /^[a-f0-9]{64}$/.test(out.links[0].sha256 ?? ""), "and binds the plan by hash");
}

// 7. A plan start spends iteration 1, exactly as an adopted judgement does.
{
  const { out, seen } = await planScenario(
    "plan start at the cap",
    [{ outcome: "escalated", question: ESCALATION_A }],
    1,
  );
  check(out.status === "stopped" && /cap/.test(out.message), "a plan start counts as the first capped iteration", out.message);
  check(/0 judgement\(s\)/.test(out.message), "and the cap message does not claim a judgement was opened", out.message);
  check(seen.filter((s) => s.kind === "arbiter").length === 0, "the capped plan chain opens no arbiter");
}

// 8. An escalation from a plan run opens the chain's first committee — and hands it the escalation,
//    not the plan. This is the check that pins the escalation decision: with the plan in the problem
//    position instead, a committee handed "here is what to build" can return a verdict against the
//    plan the caller passed to declare that question settled, and run 2 merges it unattended.
{
  const { out, seen, planFile } = await planScenario(
    "plan start escalates into a committee",
    [{ outcome: "escalated", question: ESCALATION_A }, { outcome: "shipped" }],
    2,
  );
  const arbiters = seen.filter((s) => s.kind === "arbiter");
  const orchestrators = seen.filter((s) => s.kind === "orchestrator");
  const escalation = path.join(runRoot, "run-001", "escalation-001.md");
  check(arbiters.length === 1, "the escalation opened the chain's first committee", `${arbiters.length} arbiter stage(s)`);
  check(
    arbiters.length === 1 && arbiters[0].prompt.includes(`The problem to judge is in the file ${escalation}`),
    "the escalation is the problem the committee judges",
  );
  check(arbiters.length === 1 && arbiters[0].prompt.includes(planFile), "the plan is named as standing context");
  check(
    arbiters.length === 1 && /Judge the question in the file above, not the plan\./.test(arbiters[0].prompt),
    "and the arbiter is told which of the two to judge",
  );
  check(
    arbiters.length === 1 && !arbiters[0].prompt.includes("This judgement was opened by an orchestration escalation recorded in"),
    "the ordinary reopen framing, which puts the standing problem first, is not used",
  );
  check(
    arbiters.length === 1 && /Write your own D1 from it/.test(arbiters[0].prompt),
    "the new arbiter still writes its own D1",
  );
  check(
    orchestrators.length === 2 && orchestrators[1].prompt.includes(path.join(runRoot, "run-002", "source-plan.md")),
    "run 2 is reminded that the plan is still the standing work",
  );
  check(
    orchestrators.length === 2 && orchestrators[1].prompt.includes("j001-verdict.md"),
    "and still receives the verdict that answered the escalation",
  );
  check(out.status === "shipped", "the plan chain then shipped", out.status);
  check(
    out.links.map((l) => `${l.kind}:${l.outcome}`).join(" ") === "plan:no-verdict run:escalated judgement:verdict run:shipped",
    "the record walks plan → run → judgement → run",
    out.links.map((l) => `${l.kind}:${l.outcome}`).join(" "),
  );
}

// 9. The plan refusal matrix. A plan is caller-supplied input, so it is checked for existence and
//    carriage and nothing else — no marker, no nonce, and deliberately no already-used check.
{
  reset();
  await expectPlanRefusal("a missing plan is refused", path.join(tmp, "nope.md"), "plan_missing");
  await expectPlanRefusal("a relative plan is refused", "plan.md", "plan_not_absolute");
  await expectPlanRefusal("a directory is refused", tmp, "plan_not_file");

  const empty = path.join(tmp, "empty.md");
  await expectPlanRefusal("an empty plan is refused", empty, "plan_empty", {}, () =>
    writeFileSync(empty, "   \n\n"));

  const planFile = path.join(tmp, "plan.md");
  await expectPlanRefusal(
    "a plan and an adopted judgement together are refused",
    planFile,
    "plan_and_judgement_conflict",
    { fromJudgement: path.join(judgeRoot, "judgement-007") },
    () => writeFileSync(planFile, PLAN_TEXT),
  );
}

// 10. The repeat-question brake travels as a file, not inline.
//
//     It used to be interpolated at full length, which put the third run's launch over the
//     transport's command-line ceiling — a chain refused at its last stage for a reason that has
//     nothing to do with the work.
{
  const { seen } = await scenario("brake list travels as a file", [
    { outcome: "escalated", question: ESCALATION_A },
    { outcome: "shipped" },
  ]);
  const orchestrators = seen.filter((s) => s.kind === "orchestrator");
  const askedFile = path.join(runRoot, "run-002", "asked-questions.md");
  check(orchestrators.length === 2, "two runs ran", `${orchestrators.length}`);
  check(!/asked-questions\.md/.test(orchestrators[0].prompt), "the first run has no asked-questions file to read");
  check(orchestrators[1].prompt.includes(askedFile), "the second run's prompt names the asked-questions file");
  check(/already sent 1 question/.test(orchestrators[1].prompt), "and says how many questions it holds");
  check(
    !/workers cannot observe each other/.test(orchestrators[1].prompt),
    "the question text itself is no longer interpolated into the command line",
  );
  check(
    existsSync(askedFile) && /workers cannot observe each other/.test(readFileSync(askedFile, "utf8")),
    "the file holds the full question the driver matched on",
  );
}

// ---------------------------------------------------------------- the plan copy, once the chain is running

const sha256 = (text) => createHash("sha256").update(Buffer.from(text)).digest("hex");

// A stub that takes each judgement's number from the directory the driver allocated, so it can be
// used on a chain whose judgement numbering does not start at 1 — an adopted judgement-007 is
// followed by judgement-008, and a stub counting from 1 would write a terminal the driver never
// looks for.
function makeNumberedStages(script) {
  const seen = [];
  let run = 0;
  const runStage = async ({ kind, prompt, cwd }) => {
    seen.push({ kind, cwd, prompt });
    if (kind === "arbiter") {
      const n = Number(/(\d{3})$/.exec(path.basename(cwd))[1]);
      const jid = "j" + pad3(n);
      const arbiterStep = script.arbiters ? script.arbiters[seen.filter((s) => s.kind === "arbiter").length - 1] : null;
      const terminalFile = `${jid}-${arbiterStep === "handoff" ? "verdict-handoff" : "verdict"}.md`;
      const terminalPath = path.join(cwd, terminalFile);
      writeFileSync(terminalPath, "# Verdict\n\nstatus: converged\n\nStub.\n");
      writeFileSync(
        path.join(cwd, `${jid}-ready.json`),
        JSON.stringify({
          judgementNumber: n,
          terminalFilename: terminalFile,
          terminalSha256: createHash("sha256").update(readFileSync(terminalPath)).digest("hex"),
          intentNonce: `stub-${jid}`,
        }),
      );
    } else {
      run += 1;
      const step = (script.runs || script)[run - 1] || { outcome: "shipped" };
      if (step.outcome === "escalated") {
        writeFileSync(path.join(cwd, "escalation-001.md"), `# Escalation\n\n${step.question}`);
      }
      writeFileSync(path.join(cwd, "outcome.md"), `# Outcome\n\nstatus: ${step.outcome}\n`);
      if (typeof step.after === "function") step.after();
    }
    return { ok: true, agentId: `stub-${kind}-${seen.length}` };
  };
  return { runStage, seen };
}

// 11. The plan is copied from the bytes the chain was hashed from, not re-read at every iteration.
//
//     Re-reading shipped work that was never recorded: with the plan edited between run 1 and run 2,
//     run-001/source-plan.md held the original, run-002/source-plan.md held the edit, and the
//     outcome record's sha256 described only the first. Two files of the same name with different
//     content, and nothing anywhere saying the input had changed.
{
  reset();
  const planFile = path.join(tmp, "plan.md");
  writeFileSync(planFile, PLAN_TEXT);
  const MUTATED = "# Plan\n\nLeave the retry budget where it is and delete the scheduler instead.\n";
  const { runStage } = makeStages([
    { outcome: "escalated", question: ESCALATION_A, after: () => writeFileSync(planFile, MUTATED) },
    { outcome: "shipped" },
  ]);
  const out = await runChain(
    { fromPlan: planFile, repo: tmp, project: PROJECT, maxJudgements: 2, judgementTimeout: "1m", runTimeout: "1m" },
    { runStage },
  );
  const first = path.join(runRoot, "run-001", "source-plan.md");
  const second = path.join(runRoot, "run-002", "source-plan.md");
  const copy1 = existsSync(first) ? readFileSync(first, "utf8") : "";
  const copy2 = existsSync(second) ? readFileSync(second, "utf8") : "";
  const link = out.links.find((l) => l.kind === "plan");
  check(out.status === "shipped", "the chain still ships after the caller edits the plan", JSON.stringify(out));
  check(copy1 === copy2, "every run of the chain carries the same plan bytes", `${copy1.length} vs ${copy2.length}`);
  check(copy2 === PLAN_TEXT, "and they are the bytes the chain was started from, not the edit", copy2);
  check(link && sha256(copy2) === link.sha256, "the hash in the outcome record describes every copy on disk");
  const editedLog = readFileSync(out.chainLog, "utf8");
  check(
    /warning: the plan file at .* has changed since the chain started/.test(editedLog),
    "and the edit to the caller's file is recorded rather than silently ignored",
  );
}

// 12. Losing the caller's plan file mid-chain does not kill the chain without a record.
//
//     The re-read threw ENOENT straight out of runChain: no "chain end:" line, no links, no outcome
//     record, and an empty run-002 that had consumed the run number. Detached, the only artifact was
//     a stack trace in the .log.
{
  reset();
  const planFile = path.join(tmp, "plan.md");
  writeFileSync(planFile, PLAN_TEXT);
  const { runStage } = makeStages([
    { outcome: "escalated", question: ESCALATION_A, after: () => rmSync(planFile, { force: true }) },
    { outcome: "shipped" },
  ]);
  let out = null;
  let thrown = null;
  try {
    out = await runChain(
      { fromPlan: planFile, repo: tmp, project: PROJECT, maxJudgements: 2, judgementTimeout: "1m", runTimeout: "1m" },
      { runStage },
    );
  } catch (e) {
    thrown = e;
  }
  check(thrown === null, "a plan file that disappears mid-chain does not throw out of runChain", String(thrown && thrown.message));
  check(out !== null && out.status === "shipped", "the chain finishes on the bytes it was started from", JSON.stringify(out));
  const second = path.join(runRoot, "run-002", "source-plan.md");
  check(existsSync(second) && readFileSync(second, "utf8") === PLAN_TEXT, "and run 2 still receives the plan");
  const goneLog = out ? readFileSync(out.chainLog, "utf8") : "";
  check(/chain end:/.test(goneLog), "the chain log ends with a chain end line");
  check(/warning: the plan file at .* is no longer readable/.test(goneLog), "and says the caller's file went away");
}

// 13. Caller prose copied into a run directory can never make a legitimate adoption impossible.
//
//     `existingRunReferencesJudgement` substring-scans every .md in every run for the bare terminal
//     filename, and source-plan.md is caller-authored prose. "Implement the split described in
//     j007-verdict.md." — the single most likely sentence in a plan — made a later, legitimate
//     `--from-judgement judgement-007` fail with adopted_judgement_already_used, naming a run that
//     implemented nothing of the sort. Nothing in the tool could undo it.
{
  reset();
  const planFile = path.join(tmp, "plan.md");
  writeFileSync(planFile, "# Plan\n\nImplement the split described in j007-verdict.md.\n");
  const planStages = makeStages([{ outcome: "shipped" }]);
  const planned = await runChain(
    { fromPlan: planFile, repo: tmp, project: PROJECT, maxJudgements: 1, judgementTimeout: "1m", runTimeout: "1m" },
    { runStage: planStages.runStage },
  );
  const copy = path.join(runRoot, "run-001", "source-plan.md");
  check(planned.status === "shipped", "the plan chain ships", JSON.stringify(planned));
  check(
    existsSync(copy) && /j007-verdict\.md/.test(readFileSync(copy, "utf8")),
    "and the copy the driver wrote really does name the verdict file",
  );

  const fixture = makeAdoptionFixture({ n: 7 });
  const stages = makeAdoptionStages(fixture);
  const request = {
    problem: path.join(tmp, "problem.md"),
    repo: tmp,
    project: PROJECT,
    maxJudgements: 1,
    fromJudgement: fixture.dir,
  };
  const adopted = await runChain(request, { runStage: stages.runStage });
  check(adopted.status === "shipped", "a legitimate adoption is not blocked by the caller's prose", JSON.stringify(adopted));

  // The exclusion must not blunt the check it lives in: a run that really did implement the
  // judgement still refuses the second adoption.
  const again = await runChain(request, { runStage: stages.runStage });
  check(
    again.reason === "adopted_judgement_already_used",
    "a run that recorded the adoption itself still refuses a second one",
    JSON.stringify(again),
  );
}

// 14. Every committee after the first is told the truth about what has already been judged.
//
//     The prompt gated on `plan && seed`, which holds at every judgement >= 2, so j002's arbiter was
//     told "No committee has judged this chain" while judgement-001 sat beside it — and was never
//     told what it had decided. Two judgements in one chain could return contradicting verdicts on
//     overlapping ground, and the next run merges the second unattended.
{
  const { seen, planFile } = await planScenario(
    "a plan chain's second committee",
    [
      { outcome: "escalated", question: ESCALATION_A },
      { outcome: "escalated", question: ESCALATION_B },
      { outcome: "shipped" },
    ],
    3,
  );
  const arbiters = seen.filter((s) => s.kind === "arbiter");
  check(arbiters.length === 2, "the plan chain opened two committees", `${arbiters.length}`);
  check(
    arbiters.length === 2 && arbiters[0].prompt.includes("No committee has judged this chain"),
    "the first committee is still told it is the first",
  );
  check(
    arbiters.length === 2 && !arbiters[1].prompt.includes("No committee has judged this chain"),
    "the second is not told the chain is unjudged",
    arbiters.length === 2 ? arbiters[1].prompt : "",
  );
  check(
    arbiters.length === 2 && /It has already been judged 1 time\(s\)/.test(arbiters[1].prompt),
    "it is told how many judgements came before it",
  );
  check(
    arbiters.length === 2 && arbiters[1].prompt.includes("judgement-001"),
    "and which directory holds the latest of them",
  );
  check(
    arbiters.length === 2 && arbiters[1].prompt.includes(planFile),
    "the plan is still named as standing context",
  );
  check(
    arbiters.length === 2 && /Judge the question in the file above, not the plan\./.test(arbiters[1].prompt),
    "and it is still told to judge the escalation rather than the plan",
  );
}

// 15. The same, on the needs-evidence path: a handoff seeds the next judgement without a run in
//     between, so the second committee is reached by a different route to the same prompt.
{
  reset();
  const planFile = path.join(tmp, "plan.md");
  writeFileSync(planFile, PLAN_TEXT);
  const { runStage, seen } = makeNumberedStages({
    arbiters: ["handoff", "verdict"],
    runs: [{ outcome: "escalated", question: ESCALATION_A }, { outcome: "shipped" }],
  });
  await runChain(
    { fromPlan: planFile, repo: tmp, project: PROJECT, maxJudgements: 3, judgementTimeout: "1m", runTimeout: "1m" },
    { runStage },
  );
  const arbiters = seen.filter((s) => s.kind === "arbiter");
  check(arbiters.length === 2, "the handoff opened a second committee without a run between them", `${arbiters.length}`);
  check(
    arbiters.length === 2 && !arbiters[1].prompt.includes("No committee has judged this chain"),
    "the needs-evidence path does not claim the chain is unjudged either",
  );
  check(
    arbiters.length === 2 && /It has already been judged 1 time\(s\)/.test(arbiters[1].prompt),
    "and counts the handoff judgement that preceded it",
  );
}

// 16. The cap message counts the judgements this chain actually ran.
//
//     It counted links of kind "judgement" including an adopted one, so `--from-judgement
//     judgement-007 --max-judgements 3` reported "reached the 3-iteration cap after 3 judgement(s)"
//     while the driver had run 2 arbiter stages — repeating the flag's claim, which is the one thing
//     the rewritten message exists not to do.
{
  reset();
  const fixture = makeAdoptionFixture({ n: 7 });
  const { runStage, seen } = makeNumberedStages([
    { outcome: "escalated", question: ESCALATION_A },
    { outcome: "escalated", question: ESCALATION_B },
    { outcome: "escalated", question: "## Question\n\nShould the migration run before or after the index is rebuilt, given that the rebuild locks writes?\n" },
  ]);
  const out = await runChain(
    {
      problem: path.join(tmp, "problem.md"),
      repo: tmp,
      project: PROJECT,
      maxJudgements: 3,
      fromJudgement: fixture.dir,
      judgementTimeout: "1m",
      runTimeout: "1m",
    },
    { runStage },
  );
  const arbiters = seen.filter((s) => s.kind === "arbiter").length;
  check(out.status === "stopped" && /cap/.test(out.message), "the adopted chain reached the cap", out.message);
  check(arbiters === 2, "and ran two arbiter stages under a cap of three", `${arbiters}`);
  check(
    new RegExp(`after ${arbiters} judgement\\(s\\)`).test(out.message),
    "the cap message counts the judgements the driver actually ran",
    out.message,
  );
  check(
    /judgement-007 was adopted/.test(out.message),
    "and says the adopted judgement was not one of them",
    out.message,
  );
}

rmSync(tmp, { recursive: true, force: true });
console.log(`\n${failures === 0 ? "all reopen checks passed" : `${failures} check(s) failed`}`);
process.exit(failures === 0 ? 0 : 1);
