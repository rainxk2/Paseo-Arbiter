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

import { mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from "node:fs";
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
