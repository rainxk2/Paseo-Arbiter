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

// Records what the driver asked of each stage, so the test can assert on the seed rather than only
// on the final status.
function makeStages(script) {
  const seen = [];
  let judgement = 0;
  let run = 0;
  const runStage = async ({ kind, prompt, cwd }) => {
    seen.push({ kind, cwd, prompt, brake: brakeAtLaunch(prompt) });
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

rmSync(tmp, { recursive: true, force: true });
console.log(`\n${failures === 0 ? "all reopen checks passed" : `${failures} check(s) failed`}`);
process.exit(failures === 0 ? 0 : 1);
