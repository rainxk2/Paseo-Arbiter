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

rmSync(tmp, { recursive: true, force: true });
console.log(`\n${failures === 0 ? "all reopen checks passed" : `${failures} check(s) failed`}`);
process.exit(failures === 0 ? 0 : 1);
