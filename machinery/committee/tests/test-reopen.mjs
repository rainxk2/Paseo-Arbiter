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

import { cpSync, mkdirSync, mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import path from "node:path";
import os from "node:os";
import { pathToFileURL, TEST_ROOTS } from "./test-roots.mjs";
// Set before the driver is imported: it reads COMMITTEE_DOCS when it resolves where judgements and
// runs live. Without this the suite wrote its stubs into the user's own judgement directory, where
// they sat next to real work in the chain listing and would have collided with a project of the
// same name. A test that drives production code has to be told where to put its output.
const docs = path.join(os.tmpdir(), "committee-test-docs");
process.env.COMMITTEE_DOCS = docs;
// The deployed suite's normal COMMITTEE_HOME is the operator's live home. Give the real driver its
// own copy of the transport library so a personal Grill-me switch cannot change these scenarios.
const testHome = mkdtempSync(path.join(os.tmpdir(), "committee-reopen-home-"));
cpSync(path.join(TEST_ROOTS.committeeHome, "lib"), path.join(testHome, "lib"), { recursive: true });
process.env.COMMITTEE_HOME = testHome;
process.env.COMMITTEE_SEATS = path.join(testHome, "seats.json");

const { runChain } = await import(pathToFileURL(TEST_ROOTS.driver).href);
// The real guards, not a description of them. The brake-delivery block below runs the prompt the
// driver actually built through the sanity gate that stands in front of every stage launch, and
// the hostile question through the real launch bridge.
const TRANSPORT = await import(pathToFileURL(TEST_ROOTS.transport).href);
const FAST_LAUNCH = await import(pathToFileURL(path.join(TEST_ROOTS.committeeHome, "lib", "paseo-fast-launch.mjs")).href);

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

// What the brake list looked like AT THE MOMENT the stage was launched, which is the only moment
// that matters to a real agent: it is handed a path and reads it on its first turn. Every other
// assertion about that file in this suite runs after the chain has returned, by which time a write
// deferred until after the launch has landed and looks identical. Moving the driver's writeFileSync
// to after runStage kept all five suites green until this recorded the launch instead of the
// aftermath, while every braked orchestrator was pointed at a file that did not exist yet.
function brakeAtLaunch(prompt) {
  const m = /Before escalating anything, read (.+?): the (\d+) question\(s\)/.exec(String(prompt || ""));
  if (!m) return null;
  const file = m[1];
  const existed = existsSync(file);
  const numbered = existed ? (readFileSync(file, "utf8").match(/^\d+\. /gm) || []).length : 0;
  return { file, stated: Number(m[2]), existed, numbered };
}

// The chain log's text at the moment a stage launches. Everything else this suite asserts about the
// log runs after the chain has returned, by which time a warning deferred until after the stage has
// landed and looks identical — the same aftermath-vs-launch gap `brakeAtLaunch` closes for the brake
// list. The drift warning exists to reach a human BEFORE the stage that follows the drift, so it is
// captured here, at the only moment that ordering is observable.
function chainLogAtLaunch() {
  if (!existsSync(judgeRoot)) return "";
  const logs = readdirSync(judgeRoot).filter((f) => f.startsWith("chain-"));
  return logs.length ? readFileSync(path.join(judgeRoot, logs[0]), "utf8") : "";
}

// Records what the driver asked of each stage, so the test can assert on the seed rather than only
// on the final status.
function makeStages(script) {
  const seen = [];
  let judgement = 0;
  let run = 0;
  const runStage = async ({ kind, prompt, cwd }) => {
    const planCopy = path.join(cwd, "source-plan.md");
    seen.push({
      kind,
      cwd,
      prompt,
      brake: brakeAtLaunch(prompt),
      // The plan copy is a launch input exactly like the brake list: a real agent reads it on its
      // first turn, so only its state at launch matters. A copy written after runStage returns
      // passes every after-the-chain assertion and still pointed a live orchestrator at nothing.
      planAtLaunch: existsSync(planCopy) ? readFileSync(planCopy, "utf8") : null,
      logAtLaunch: chainLogAtLaunch(),
    });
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
      // the plan file while the chain is still running is the whole of the frozen-bytes property.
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

// 6. The brake is delivered as a file in the run directory, not as text on the command line.
//
// The list is the one place in this system where AGENT-AUTHORED FREE TEXT was interpolated into a
// command line, and both of the guards standing in front of a stage launch were written for
// machine-generated strings:
//
//   * assertShellSafe refuses ANY '%' in ANY argument on win32, before the length check and naming
//     the whole vector rather than the argument that carried it. "The cache hit rate sits near 40%"
//     killed the stage.
//   * assertPromptSane — which is not win32-only — refuses /\bNaN\b|\bundefined\b|\[object Object\]/
//     anywhere in the prompt, under the reason `prompt_interpolation_broken`. A question about what
//     a finder should do when it returns `undefined` therefore refused the launch and named a driver
//     interpolation bug that does not exist, destroying the diagnosis the guard exists to buy.
//
// So the question below is deliberately built out of every shape that used to be fatal, and it is
// asserted VERBATIM in the file: the point of moving it off the command line is that nothing has to
// be rewritten to survive the trip, and a brake list whose words were altered is worse than an
// advisory one — the orchestrator would be comparing its next question against text nobody wrote.
const HOSTILE_QUESTION =
  "## Question\n\nThe cache hit rate sits near 40% after the change and `i % 2` still picks the " +
  "shard; should %TEMP% be honoured when the finder returns undefined for a missing brief, or is " +
  "NaN the better sentinel there?\n";
{
  const { out, seen } = await scenario("the brake travels as a file", [
    { outcome: "escalated", question: HOSTILE_QUESTION },
    { outcome: "shipped" },
  ]);
  const orchestrators = seen.filter((s) => s.kind === "orchestrator");
  check(orchestrators.length === 2, "the hostile question reopened and reached a second run", `${orchestrators.length} run(s)`);
  const second = orchestrators[orchestrators.length - 1];
  const askedFile = path.join(second.cwd, "asked-questions.md");

  check(existsSync(askedFile), "the driver wrote asked-questions.md into the run directory", askedFile);
  const askedText = existsSync(askedFile) ? readFileSync(askedFile, "utf8") : "";
  for (const fragment of ["40% after the change", "i % 2", "%TEMP%", "returns undefined", "NaN the better sentinel"]) {
    check(askedText.includes(fragment), `  and the question reached it verbatim: ${JSON.stringify(fragment)}`);
  }

  // The brake's whole purpose: the orchestrator must be told where the list is.
  check(second.prompt.includes(askedFile), "the second orchestrator is told the absolute path of that list");
  check(/escalat/i.test(second.prompt), "  and told what the list is for");

  // The list must be on disk when the agent starts, not merely by the time the chain returns, and
  // the count the prompt asserts must be the count the file holds. Both are claims the prompt makes
  // about a file; neither was cross-checked against the file until now.
  check(second.brake !== null, "  and the brake sentence matches the one the driver documents");
  check(second.brake?.existed === true, "  and that file exists at the moment the stage is launched");
  check(
    second.brake !== null && second.brake.stated === second.brake.numbered,
    "  and the count the prompt states is the count the file holds",
    second.brake ? `${second.brake.stated} stated, ${second.brake.numbered} in file` : "no brake",
  );

  // ...and none of the question is in the prompt any more.
  check(!second.prompt.includes("cache hit rate"), "no part of the question text reaches the prompt");
  check(!second.prompt.includes("%"), "no percent sign from an agent's sentence reaches the stage prompt");
  check(
    TRANSPORT.assertPromptSane(second.prompt, [second.cwd]).ok,
    "the prompt passes the sanity gate that runs before every launch",
    TRANSPORT.assertPromptSane(second.prompt, [second.cwd]).reason || "",
  );
  // The old check here — that the argument vector carrying the prompt passed the shell guard — is
  // vacuous now: no argument vector carries a prompt, because every launch rides the payload-file
  // bridge. The stronger property replaces it: even the hostile question ITSELF, percent signs and
  // `undefined` and all, can ride a launch payload byte for byte through the REAL launcher.
  {
    const bridgeDir = path.join(tmp, "hostile-bridge");
    mkdirSync(bridgeDir, { recursive: true });
    let payload = null;
    const spawnStub = (_exe, args) => {
      payload = JSON.parse(readFileSync(args[3], "utf8"));
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      queueMicrotask(() => {
        child.stdout.emit(
          "data",
          JSON.stringify({ agentId: "hostile-stub", status: "running", provider: "claude", cwd: second.cwd, title: "Hostile" }),
        );
        child.emit("close", 0);
      });
      return child;
    };
    const launched = await FAST_LAUNCH.launchFastAgent(
      { fast: false, provider: "claude", cwd: second.cwd, prompt: HOSTILE_QUESTION },
      {
        resolveRuntime: () => ({ exe: "C:\\Paseo\\Paseo.exe", runner: "C:\\Paseo\\runner.js", asar: "C:\\Paseo\\app.asar" }),
        entryPath: "C:\\committee\\fast-launch-entry.mjs",
        payloadDirectory: bridgeDir,
        spawn: spawnStub,
      },
    );
    check(launched.agentId === "hostile-stub", "the hostile question itself can ride a launch payload and launch anyway");
    check(payload !== null && payload.initialPrompt === HOSTILE_QUESTION, "byte for byte, shell metacharacters and all");
  }
  check(out.status === "shipped", "and the chain still shipped", out.status);
}

// 7. The brake still brakes, and the file grows while the prompt does not.
{
  const { out, seen } = await scenario("two questions, then a repeat", [
    { outcome: "escalated", question: ESCALATION_A },
    { outcome: "escalated", question: ESCALATION_B },
    { outcome: "escalated", question: ESCALATION_A.replace("Should the retry budget live in", "Where should the retry budget live —") },
  ]);
  const orchestrators = seen.filter((s) => s.kind === "orchestrator");
  check(orchestrators.length === 3, "two distinct questions reopened twice", `${orchestrators.length} run(s)`);
  const files = orchestrators.map((o) => path.join(o.cwd, "asked-questions.md"));
  check(!existsSync(files[0]), "the first run has no list: nothing has been asked yet");
  const one = existsSync(files[1]) ? readFileSync(files[1], "utf8") : "";
  const two = existsSync(files[2]) ? readFileSync(files[2], "utf8") : "";
  check(/retry budget/.test(one) && !/cache be invalidated/.test(one), "the second run's list holds the first question only");
  check(/retry budget/.test(two) && /cache be invalidated/.test(two), "the third run's list holds both");
  check(two.length > one.length, "the list on disk grows with the chain", `${one.length} then ${two.length}`);

  // Every braked run must find its list already on disk, and the count the prompt asserts must be
  // the count the file holds. The one-question case cannot see a count that is merely hard-coded to
  // one, so the claim is pinned here, where the third run carries two.
  for (const o of orchestrators.slice(1)) {
    check(o.brake?.existed === true, `run at ${path.basename(o.cwd)}: its list exists when it launches`);
  }
  const third = orchestrators[2];
  check(
    third.brake !== null && third.brake.stated === third.brake.numbered && third.brake.numbered === 2,
    "the third run is told two questions, and two is what its file holds",
    third.brake ? `${third.brake.stated} stated, ${third.brake.numbered} in file` : "no brake",
  );

  // The property that keeps the ceiling reachable, asserted on the real prompts the driver built:
  // the file grew and the prompt did not.
  const promptGrowth = orchestrators[2].prompt.length - orchestrators[1].prompt.length;
  const pathGrowth = files[2].length - files[1].length;
  check(
    promptGrowth === pathGrowth,
    "the prompt grows only by the run directory's own name, never by the questions",
    `prompt +${promptGrowth}, path +${pathGrowth}`,
  );

  // And the driver's own refusal — the half of the brake that was never advisory — still fires.
  check(out.status === "stopped" && /already answered/.test(out.message), "the repeat still stops the chain", out.message);
}

// ---------------------------------------------------------------- starting from a plan

// 8. A plan start ships without ever opening a judgement.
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
  // The same launch-time discipline the brake file has: the copy must be on disk when the agent
  // starts, not merely by the time the chain returns. Deferring the writeFileSync to after the
  // stage keeps every other check here green.
  check(seen[0].planAtLaunch === PLAN_TEXT, "and the copy exists, whole, at the moment the stage launches");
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

// 9. A plan start spends iteration 1, exactly as an adopted judgement does.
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

// 10. An escalation from a plan run opens the chain's first committee — and hands it the escalation,
//     not the plan. This is the check that pins the escalation decision: with the plan in the
//     problem position instead, a committee handed "here is what to build" can return a verdict
//     against the plan the caller passed to declare that question settled, and run 2 merges it
//     unattended.
{
  const { out, seen, planFile } = await planScenario(
    "plan start escalates into a committee",
    [{ outcome: "escalated", question: ESCALATION_A }, { outcome: "shipped" }],
    2,
  );
  const arbiters = seen.filter((s) => s.kind === "arbiter");
  const orchestrators = seen.filter((s) => s.kind === "orchestrator");
  const escalation = path.join(runRoot, "run-001", "escalation-001.md");
  const frozen = path.join(runRoot, "run-001", "source-plan.md");
  check(arbiters.length === 1, "the escalation opened the chain's first committee", `${arbiters.length} arbiter stage(s)`);
  check(
    arbiters.length === 1 && arbiters[0].prompt.includes(`The problem to judge is in the file ${escalation}`),
    "the escalation is the problem the committee judges",
  );
  // The standing context is the DRIVER'S FROZEN COPY, never the caller's live path. The runs
  // implement the bytes validatePlan hashed; a committee pointed at the live file reads whatever it
  // holds NOW, so after a mid-chain edit the committee and the implementation worked from different
  // plans — with the driver having decided the live bytes were not authoritative and then sending
  // the committee to exactly those.
  check(arbiters.length === 1 && arbiters[0].prompt.includes(frozen), "the frozen plan copy is named as standing context");
  check(arbiters.length === 1 && !arbiters[0].prompt.includes(planFile), "and the caller's live path is not");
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

// 11. The plan refusal matrix. A plan is caller-supplied input, so it is checked for existence and
//     carriage and nothing else — no marker, no nonce, and deliberately no already-used check. The
//     two conflicts are refusals rather than preferences: three flags name iteration 1's input, and
//     quietly preferring one of them is how a flag comes to accept a value and change nothing.
{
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
  await expectPlanRefusal(
    "a plan and a problem together are refused",
    planFile,
    "plan_and_problem_conflict",
    { problem: path.join(tmp, "problem.md") },
    () => writeFileSync(planFile, PLAN_TEXT),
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

// 12. The plan is copied from the bytes the chain was hashed from, not re-read at every iteration.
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

// 13. Losing the caller's plan file mid-chain does not kill the chain without a record.
//
//     The re-read threw ENOENT straight out of runChain: no "chain end:" line, no links, no outcome
//     record, and an empty run-002 that had consumed the run number. Detached, the only artifact
//     would have been a stack trace in the .log.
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

// 14. The committee of a drifted plan chain is sent to the frozen bytes, and the drift is on record
//     BEFORE that committee launches.
//
//     Round 2's own recheck on the old branch: the arbiter was seeded with `plan.file` — the
//     caller's live path — while every run carried the frozen bytes, so a committee judged an
//     escalation against a plan the chain was not implementing; and `planFileDrift` ran only in the
//     orchestration block, so the warning landed in the log AFTER the committee that read the
//     drifted file. Neither defect is visible in a chain whose caller never edits the plan, which
//     is why this case edits it in the gap the escalation opens.
{
  reset();
  const planFile = path.join(tmp, "plan.md");
  writeFileSync(planFile, PLAN_TEXT);
  const MUTATED = "# Plan\n\nDo the opposite of everything the original plan said.\n";
  const { runStage, seen } = makeStages([
    { outcome: "escalated", question: ESCALATION_A, after: () => writeFileSync(planFile, MUTATED) },
    { outcome: "shipped" },
  ]);
  const out = await runChain(
    { fromPlan: planFile, repo: tmp, project: PROJECT, maxJudgements: 2, judgementTimeout: "1m", runTimeout: "1m" },
    { runStage },
  );
  const arbiters = seen.filter((s) => s.kind === "arbiter");
  const frozen = path.join(runRoot, "run-001", "source-plan.md");
  check(out.status === "shipped" && arbiters.length === 1, "the drifted chain still runs its committee", JSON.stringify(out));
  // WHICH bytes the arbiter prompt names: the path in the prompt holds the frozen text, and the
  // path holding the drifted text is not in the prompt at all.
  check(arbiters.length === 1 && arbiters[0].prompt.includes(frozen), "the arbiter is seeded with the frozen copy");
  check(arbiters.length === 1 && !arbiters[0].prompt.includes(planFile), "and never with the caller's live path");
  check(readFileSync(frozen, "utf8") === PLAN_TEXT, "the path the prompt names holds the bytes the chain was hashed from");
  check(readFileSync(planFile, "utf8") === MUTATED, "while the caller's file holds the drift the committee never sees");
  check(
    arbiters.length === 1 && /warning: the plan file at .* has changed since the chain started/.test(arbiters[0].logAtLaunch),
    "the drift is in the chain log at the moment the committee launches, not after it",
  );
}

// 15. Caller prose copied into a run directory can never make a legitimate adoption impossible.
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

// 16. Every committee after the first is told the truth about what has already been judged.
//
//     The old branch gated the sentence on the plan alone, which holds at every judgement >= 2, so
//     j002's arbiter was told "No committee has judged this chain" while judgement-001 sat beside
//     it — and was never told what it had decided. Two judgements in one chain could return
//     contradicting verdicts on overlapping ground, and the next run merges the second unattended.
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
    arbiters.length === 2 && arbiters[1].prompt.includes(path.join(runRoot, "run-002", "source-plan.md")),
    "the frozen plan copy is still named as standing context",
  );
  check(
    arbiters.length === 2 && !arbiters[1].prompt.includes(planFile),
    "and the caller's live path still is not",
  );
  check(
    arbiters.length === 2 && /Judge the question in the file above, not the plan\./.test(arbiters[1].prompt),
    "and it is still told to judge the escalation rather than the plan",
  );
}

// 17. The same, on the needs-evidence path: a handoff seeds the next judgement without a run in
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

// 18. The cap message counts the judgements this chain actually ran.
//
//     It counted links of kind "judgement" including an adopted one, so `--from-judgement
//     judgement-007 --max-judgements 3` reported "reached the 3-iteration cap after 3 judgement(s)"
//     while the driver had run 2 arbiter stages — repeating the flag's claim, which is the one
//     thing the rewritten message exists not to do.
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

// ---- sidebar placement seam. With a placement the stage launches in the repository and carries
// the workspace it was placed in; its stage directory travels separately and is still where it
// writes. With a failed placement it launches in its stage directory as before, and the chain log
// says why. The stub writes where the driver says the stage directory is, as a real agent reads
// it from its prompt.
{
  reset();
  const inner = makeStages([{ outcome: "shipped" }]);
  const launches = [];
  const runStage = async (args) => {
    launches.push({ kind: args.kind, cwd: args.cwd, progressDir: args.progressDir, workspace: args.workspace });
    return inner.runStage({ ...args, cwd: args.progressDir ?? args.cwd });
  };
  const asked = [];
  const out = await runChain(
    {
      problem: path.join(tmp, "problem.md"),
      repo: tmp,
      project: PROJECT,
      maxJudgements: 1,
      judgementTimeout: "1m",
      runTimeout: "1m",
    },
    {
      runStage,
      placeStages: true,
      resolveWorkspace: async ({ repo, title }) => {
        asked.push({ repo, title });
        return title === "Committee - 001"
          ? { ok: true, workspaceId: "wks-arbiter-loop", created: true }
          : { ok: false, reason: "workspace_ls_failed", detail: "daemon down" };
      },
    },
  );
  check(out.status === "shipped", "a placed chain still ships", out.message);
  check(
    asked.map((a) => a.title).join(",") === "Committee - 001,Orchestration - 001",
    "the judgement asks for its Committee workspace and the run for its Orchestration one, both numbered",
    asked.map((a) => a.title).join(","),
  );
  check(asked.every((a) => a.repo === path.resolve(tmp)), "placement is asked for at the repository, never at a stage directory");
  const [arbiter, orchestrator] = launches;
  check(
    arbiter && arbiter.workspace === "wks-arbiter-loop" && arbiter.cwd === path.resolve(tmp),
    "a placed arbiter launches in the repository, in the workspace it was placed in",
    JSON.stringify(arbiter),
  );
  check(arbiter && path.basename(arbiter.progressDir) === "judgement-001", "and its judgement directory travels separately", arbiter && arbiter.progressDir);
  check(
    orchestrator && orchestrator.workspace === null && orchestrator.cwd === orchestrator.progressDir && path.basename(orchestrator.cwd) === "run-001",
    "a stage whose placement failed launches in its stage directory with no workspace, as before",
    JSON.stringify(orchestrator),
  );
  const logText = readdirSync(judgeRoot)
    .filter((f) => f.startsWith("chain-"))
    .map((f) => readFileSync(path.join(judgeRoot, f), "utf8"))
    .join("\n");
  check(/stage "Committee - 001" → workspace wks-arbiter-loop under .*\(created\)/.test(logText), "the chain log records the placement and whether the workspace was created or reused", logText.slice(-300));
  check(
    /warning: stage "Orchestration - 001" could not be placed under the repository \(workspace_ls_failed: daemon down\); launching in .*run-001/.test(logText),
    "and names the failed placement and where the stage went instead",
    logText.slice(-300),
  );
}

// Stubbed by default: a chain driven with a stub stage asks Paseo for no workspace at all, so no
// test in this suite reaches the daemon by accident.
{
  reset();
  const { runStage } = makeStages([{ outcome: "shipped" }]);
  let placementsAsked = 0;
  const out = await runChain(
    {
      problem: path.join(tmp, "problem.md"),
      repo: tmp,
      project: PROJECT,
      maxJudgements: 1,
      judgementTimeout: "1m",
      runTimeout: "1m",
    },
    {
      runStage,
      resolveWorkspace: async () => {
        placementsAsked++;
        return { ok: true, workspaceId: "never" };
      },
    },
  );
  check(out.status === "shipped" && placementsAsked === 0, "a stubbed chain never asks for a workspace unless told to place its stages", `${placementsAsked}`);
}

rmSync(tmp, { recursive: true, force: true });
if (path.dirname(path.resolve(testHome)) !== path.resolve(os.tmpdir()) ||
    !path.basename(testHome).startsWith("committee-reopen-home-")) {
  throw new Error(`refusing to remove test home outside the temp directory: ${testHome}`);
}
rmSync(testHome, { recursive: true, force: true });
console.log(`\n${failures === 0 ? "all reopen checks passed" : `${failures} check(s) failed`}`);
process.exit(failures === 0 ? 0 : 1);
