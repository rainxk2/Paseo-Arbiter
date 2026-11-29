// Unit tests for the pure logic inside the three runners — the parts that decide what a worker is
// told and how its result is read, without spawning anything.
//
// These functions are not exported (the runners are CLI entry points), so each is lifted out of the
// source by name and evaluated. That is deliberate: it tests the shipped text rather than a copy,
// so a change to the runner is a change to what is tested here.

import { copyFileSync, readFileSync, readdirSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, existsSync, appendFileSync } from "node:fs";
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

// ---------------------------------------------------------------- committee: the round-1 prompt is frozen, later rounds may name a handoff

// The first-round prompt is pinned byte for byte to what the runner produced before the handoff
// existed. Nothing about the handoff may reach a first-round member through the prompt: the
// obligation to WRITE one comes from the installed member skill, and the path to READ one is
// appended only for a round that has a predecessor, only for the same seat.
section("committee — R1 is byte-identical to the pre-handoff runner; a handoff is named only to the same seat's successor");
{
  const s = src("committee/spawn-round.mjs");
  const memberPrompt = new Function(`${lift(s, "memberPrompt")}; return memberPrompt;`)();
  const D = "D:\\j\\judgement-001";
  const R1_PROMPT_PRE_HANDOFF =
    "Use the committee-member skill and follow it exactly. Judgement directory: D:\\j\\judgement-001. Round: 1. Your seat id: c1. " +
    "Read round-1/document-1.md in that directory and write your evidence to round-1/c1/evidence1-c1.md, then its .done sentinel. " +
    "This is analysis only: do not edit the repository, its worktree, or any working file. " +
    'Never run "paseo daemon stop" or "paseo daemon restart", and never send a shutdown RPC: you are an agent inside that daemon, so stopping it kills you before it can start again and takes down every seat in this judgement. Every other paseo command is allowed. ' +
    "Do not read the committee skill; it is the Arbiter's guide, not yours. " +
    "Your only browser is the Playwright MCP toolset (mcp__playwright__browser_*, headless Edge); the bundled in-app Browser skill and node_repl are unavailable here.";
  eq(memberPrompt(D, 1, "c1"), R1_PROMPT_PRE_HANDOFF, "R1 prompt is byte-identical to the pre-handoff runner");
  eq(memberPrompt(D, 1, "c1", true), R1_PROMPT_PRE_HANDOFF, "R1 has no predecessor, so even a handed flag changes nothing");
  eq(memberPrompt(D, 2, "c1"), memberPrompt(D, 2, "c1", null), "a later round without a handoff is the plain prompt");
  check(!memberPrompt(D, 2, "c1").includes("handoff"), "  and says nothing about a handoff");

  const p1 = memberPrompt(D, 2, "c1", true);
  const p2 = memberPrompt(D, 2, "c2", true);
  check(!/[\r\n]/.test(p1), "the handed prompt stays a single line");
  check(p1.startsWith(memberPrompt(D, 2, "c1")), "the handed prompt is today's prompt with a sentence appended, never a rewrite");
  check(p1.includes("round-1/c1/R1-C1-handoff.md"), "names the same seat's previous-round handoff by its exact path");
  check(!p1.includes("c2") && !p1.includes("C2"), "c1's prompt never names the other seat");
  check(/re-verify/i.test(p1) && /do not redo/i.test(p1), "tells the successor to re-verify before relying and not to redo established basics");
  check(/nothing is deleted|never delete/i.test(p1), "tells the successor the handoff is cumulative");
  check(/other seat never sees it/i.test(p1), "tells the successor the handoff never crosses seats");
  const neutral = (p) => p.split("c1").join("SEAT").split("C1").join("SEAT").split("c2").join("SEAT").split("C2").join("SEAT");
  eq(neutral(p1), neutral(p2), "both seats receive byte-identical handed prompts apart from the seat id");
  check(!/claude|codex|sonnet|luna|gpt|opus|fable|anthropic|openai/i.test(p1), "the handed prompt carries no provider or model — blinding holds");
  check(!/\bfast\b/i.test(p1), "the handed prompt has no fast setting");
}

// ---------------------------------------------------------------- committee: the handoff file, its seal, and the never-delete rule

// The handoff is the same seat's investigation record, carried forward whole from round to round.
// The runner never reads it for content — it hashes it, checks the item set is a superset of what
// the seat was handed, checks every recurring item gained this round's mark, and scans it for a
// provider or model name. Every answer is a status word so the result stays blinded.
section("committee — handoff parsing, blinding scan, seal, tamper detection, and the superset rule");
{
  const s = src("committee/spawn-round.mjs");
  const { createHash } = await import("node:crypto");
  const same = (got, want, label) => check(JSON.stringify(got) === JSON.stringify(want), label, JSON.stringify(got));
  const constants = s.slice(s.indexOf("const HANDOFF_MARKER"), s.indexOf("\n", s.indexOf("const HANDOFF_MAX_BYTES")) + 1);
  check(/const HANDOFF_MARKER = "# Handoff"/.test(constants), "the handoff marker is a heading, not a hidden comment");
  const source = [
    'const STUB_MARKER = "<!-- committee-member evidence stub";',
    constants,
    lift(s, "evidencePath"),
    lift(s, "handoffPath"),
    lift(s, "submissionState"),
    lift(s, "seatKey"),
    lift(s, "sha256File"),
    lift(s, "parseHandoff"),
    lift(s, "inspectHandoffBlinding"),
    lift(s, "inspectHandoffFile"),
    lift(s, "buildSeal"),
    lift(s, "predecessorHandoff"),
    lift(s, "handoffReport"),
    "return { HANDOFF_MAX_BYTES, handoffPath, parseHandoff, inspectHandoffBlinding, inspectHandoffFile, buildSeal, predecessorHandoff, handoffReport, sha256File };",
  ].join("\n");
  const H = new Function("existsSync", "readFileSync", "createHash", "path", source)(existsSync, readFileSync, createHash, path);

  eq(H.handoffPath("D:\\j", 2, "c1"), path.join("D:\\j", "round-2", "c1", "R2-C1-handoff.md"), "the handoff sits beside the evidence under the operator's name");
  eq(H.HANDOFF_MAX_BYTES, 65536, "the size cap is one named constant");

  // ---- parsing: bracketed item ids, a status per item, and the per-round check mark on recurring items
  const HANDOFF = [
    "# Handoff — round 2, seat C1",
    "",
    "## Items",
    "",
    "### [R1-C1-01] Scheduler takes the mutex before the read",
    "- Status: done — R1: checked",
    "- Need: whether scheduler.ts reads state under the lock",
    "- Sources: `C:\\src\\app\\src\\main\\runtime\\scheduler.ts` L40-72",
    "- Established: the mutex is taken at L45 before the read at L51",
    "",
    "### [R1-C1-02] CI image pins Node 22",
    "- Status: recurring",
    "- Checks: R1 checked, R2 checked",
    "- Need: re-check each round; the answer changes how the test failures read",
    "",
    "### [R2-C1-01] Retry budget is three",
    "- Status: open",
    "- Sources: https://example.test/docs/retries section 3.2",
    "",
    "### [R1-C1-03] Cache invalidation order",
    "- Status: recurring",
    "- Checks: R1 checked",
    "",
  ].join("\n");
  const parsed = H.parseHandoff(HANDOFF, 2);
  eq(parsed.marker, true, "a file whose first line is the handoff heading carries the marker");
  same(parsed.ids, ["R1-C1-01", "R1-C1-02", "R2-C1-01", "R1-C1-03"], "every bracketed heading is an item id");
  same(parsed.recurring, ["R1-C1-02", "R1-C1-03"], "recurring items are those whose status says so");
  same(parsed.unchecked, ["R1-C1-03"], "a recurring item without this round's mark is unchecked");
  same(H.parseHandoff(HANDOFF, 1).unchecked, [], "  and the same file read as round 1 has every recurring item checked");
  same(H.parseHandoff(HANDOFF, 12).unchecked, ["R1-C1-02", "R1-C1-03"], "  R1 checked does not satisfy R12");
  same(H.parseHandoff("\n\n# Handoff\n### [A] x\n- Status: recurring — R1: checked\n", 1).unchecked, [], "a check mark on the Status line itself counts, and leading blank lines do not hide the marker");
  same(H.parseHandoff("# Handoff\n### [A] x\n- Status: recurring\n", 1).unchecked, ["A"], "a recurring item with no mark at all is unchecked");
  eq(H.parseHandoff("Investigation notes\n### [A] x\n", 1).marker, false, "a file that does not open with the heading has no marker");
  same(H.parseHandoff("", 1).ids, [], "an empty file has no items");
  same(H.parseHandoff("# Handoff\n### [A] one\n- Status: Recurring\n- Checks: r1: CHECKED\n", 1).unchecked, [], "status and check marks are case-insensitive");

  // ---- blinding scan: self-identification and metadata are flagged; paths, code spans, and
  // fixture names that carry vendor strings are not, because a judgement on an LLM-tooling repository
  // cites them honestly. The pinned seat's own ids are flagged as bare tokens.
  const seatCfg = { provider: "claude", model: "claude-opus-5" };
  const flagged = (text, cfg = seatCfg) => H.inspectHandoffBlinding(text, cfg);
  eq(flagged("As Claude, I established that the lock is taken first.", seatCfg), true, "self-identification is flagged");
  // The scan must be the same for every seat, or the flag itself is a tell. The first version
  // flagged only the writing seat's own ids: one sentence naming a provider appeared in both
  // handoffs, only the seat running that provider was flagged, and the Arbiter reads the flags —
  // which un-blinded the seat the flag reported on. Now every configured id and every vendor word
  // is flagged whoever wrote it, so a flag means "mentioned a vendor word", never "named itself".
  const bothSeats = { c1: { provider: "claude", model: "claude-opus-5" }, c2: { provider: "codex", model: "gpt-5.6-luna" } };
  const sentence = "The claude provider maps to a skills home.";
  eq(flagged(sentence, bothSeats), true, "a sentence naming a provider is flagged when scanned for c1");
  eq(flagged(sentence, { c1: bothSeats.c2, c2: bothSeats.c1 }), true, "  and identically when the seats are swapped — the scan is seat-independent");
  eq(flagged("The gpt-5.6-luna model was slow here.", { provider: "claude", model: "claude-opus-5" }), true, "the OTHER seat's model id is flagged from a single-seat record too, via the vendor list");
  for (const t of [
    "I was built by Anthropic and read the file.",
    "This seat runs on an Anthropic model.",
    "This seat runs on OpenAI's flagship reasoning model.",
    "I am a large language model trained by OpenAI.",
    "Vendor - Anthropic",
    "(this member = Opus)",
    "Written by the Sonnet-class member.",
  ]) {
    eq(flagged(t, bothSeats), true, `vendor wording is flagged: ${JSON.stringify(t)}`);
  }
  eq(flagged("The retry budget lives in the scheduler; see scheduler.ts:42.", bothSeats), false, "ordinary prose with no vendor word is not flagged");
  eq(flagged("model: gpt-5.6-luna\n", { provider: "codex", model: "gpt-5.6-luna" }), true, "a model metadata line is flagged");
  eq(flagged("- Provider: codex\n", { provider: "codex", model: null }), true, "a bulleted provider line is flagged");
  eq(flagged("I am Codex and I read the file.", { provider: "codex", model: null }), true, "'I am <name>' is flagged");
  eq(flagged("My provider rate-limited the run.", seatCfg), true, "'my provider' is flagged");
  eq(flagged("The seat config names claude-opus-5 for c1.", seatCfg), true, "the pinned model id bare in prose is flagged");
  eq(flagged("The claude provider maps to a skills home.", seatCfg), true, "the pinned provider id bare in prose is flagged");
  eq(flagged("The runner reads C:\\Users\\x\\.claude\\skills\\committee\\spawn-round.mjs L215.", seatCfg), false, "a path carrying the provider name is a citation, not a leak");
  eq(flagged("See tests/fixtures-paseo/feature-claude-opus-5.json for the captured shape.", seatCfg), false, "a fixture path carrying the model id is not a leak");
  eq(flagged("The API shape is at https://example.test/claude/reference and C:/tools/claude-opus-5/bin.", seatCfg), false, "a URL or path whose separator directly precedes the id is still a citation — this is what the path stripping is for");
  eq(flagged("The config line is `provider: \"claude\"` and the model key is `claude-opus-5`.", seatCfg), false, "inline code spans are citations");
  eq(flagged("```json\n{ \"provider\": \"claude\", \"model\": \"claude-opus-5\" }\n```\n", seatCfg), false, "fenced blocks are citations");
  eq(flagged("The retry budget is three; established from the docs.", seatCfg), false, "ordinary prose is not flagged");
  eq(flagged("The data model is the aggregate; the model: field on the row is unrelated.", seatCfg), false, "'model:' mid-sentence is not a metadata line");

  // ---- the seal: evidence and handoff hashed at first sight of the sentinel, recorded outside the
  // judgement directory, and re-verified before the successor launches
  const dir = path.join(os.tmpdir(), "runner-test-handoff");
  rmSync(dir, { recursive: true, force: true });
  const seatDir = (r, seat) => path.join(dir, `round-${r}`, seat);
  const submit = (r, seat, handoff) => {
    mkdirSync(seatDir(r, seat), { recursive: true });
    writeFileSync(path.join(seatDir(r, seat), `evidence${r}-${seat}.md`), `# Evidence R${r} ${seat}\n\nReal analysis.\n`);
    if (handoff !== null) writeFileSync(path.join(seatDir(r, seat), `R${r}-${seat.toUpperCase()}-handoff.md`), handoff);
    writeFileSync(path.join(seatDir(r, seat), `evidence${r}-${seat}.md.done`), "");
  };
  const pin = { seats: { c1: seatCfg, c2: { provider: "codex", model: "gpt-5.6-luna" } }, seals: {}, handoffs: {} };
  const R1_HANDOFF = HANDOFF.replace("round 2", "round 1").replace("R1 checked, R2 checked", "R1 checked").replace(/### \[R2-C1-01\][\s\S]*?\n\n/, "");
  submit(1, "c1", R1_HANDOFF);
  submit(1, "c2", "# Handoff — round 1, seat C2\n\n### [R1-C2-01] Something\n- Status: open\n");

  const before = readdirSync(dir).sort();
  const seal1 = H.buildSeal(dir, 1, "c1", pin, "await");
  same(readdirSync(dir).sort(), before, "sealing writes nothing into the judgement directory — a runner-written file there would read as member progress");
  eq(seal1.handoffStatus, "ok", "a well-formed handoff seals as ok");
  eq(seal1.evidence, H.sha256File(path.join(seatDir(1, "c1"), "evidence1-c1.md")), "the seal carries the evidence hash");
  eq(seal1.handoff, H.sha256File(path.join(seatDir(1, "c1"), "R1-C1-handoff.md")), "the seal carries the handoff hash");
  same(seal1.items, ["R1-C1-01", "R1-C1-02", "R1-C1-03"], "the seal records the item ids");
  same(seal1.violations, [], "a compliant round-1 handoff has no violations");
  eq(seal1.baseline, null, "round 1 has no baseline to be a superset of");
  eq(seal1.sealedBy, "await", "the seal records which path first saw the sentinel");
  same(H.handoffReport(seal1), { status: "ok", items: 3 }, "the report carries counts and a status word, never item text");

  // Blinding on the seal: a handoff that names its own provider is a violation reported by name,
  // with no matched text in the record.
  pin.seals["1:c2"] = H.buildSeal(dir, 1, "c2", pin, "await");
  writeFileSync(path.join(seatDir(1, "c2"), "R1-C2-handoff.md"), "# Handoff — round 1, seat C2\n\nAs Codex I checked this.\n### [R1-C2-01] Something\n- Status: open\n");
  const leaky = H.buildSeal(dir, 1, "c2", pin, "await");
  same(leaky.violations, ["names_provider"], "a handoff naming its seat's provider is a names_provider violation");
  check(!JSON.stringify(leaky).includes("Codex"), "  and the seal never records the matched text");
  same(H.handoffReport(leaky), { status: "ok", items: 1, violations: ["names_provider"] }, "  the report names the violation only");

  // ---- the handoff decision for round 2, seat c1
  pin.seals["1:c1"] = seal1;
  const decide = () => H.predecessorHandoff({ dir, round: 2, seat: "c1", pin });
  const handed = decide();
  eq(handed.handed, true, "an intact, sealed predecessor handoff is handed to the same seat's successor");
  same(handed.report, { evidence: "verified", handoff: "handed" }, "  and the launch report says so");
  // Guarded reads: two mutations (seal without the handoff hash; predecessor read from the other
  // seat) leave no "2:c1" record, and an unguarded `.items` crashed the suite here instead of
  // failing by name — the same class the plugin suite fixed in 2134ba6.
  same(pin.handoffs["2:c1"]?.items ?? null, ["R1-C1-01", "R1-C1-02", "R1-C1-03"], "  recording what was handed as the successor's baseline");
  eq(pin.handoffs["2:c1"]?.from ?? null, "round-1/c1/R1-C1-handoff.md", "  by its relative path");
  same(H.predecessorHandoff({ dir, round: 1, seat: "c1", pin }), { handed: false }, "round 1 has no predecessor and no report");

  const handoffFile = path.join(seatDir(1, "c1"), "R1-C1-handoff.md");
  const original = readFileSync(handoffFile);
  writeFileSync(handoffFile, original + "\n### [R1-C1-99] Added after the sentinel\n- Status: open\n");
  const tampered = decide();
  eq(tampered.handed, false, "a handoff changed after its seal is withheld");
  eq(tampered.report.handoff, "tampered", "  and reported as tampered");
  writeFileSync(handoffFile, original);
  eq(decide().handed, true, "restoring the bytes restores the handoff");

  const evidenceFile = path.join(seatDir(1, "c1"), "evidence1-c1.md");
  const originalEvidence = readFileSync(evidenceFile);
  writeFileSync(evidenceFile, originalEvidence + "\nA line added after the seal.\n");
  eq(decide().report.evidence, "tampered", "evidence changed after its seal is reported as tampered");
  writeFileSync(evidenceFile, originalEvidence);

  rmSync(handoffFile, { force: true });
  const missing = decide();
  eq(missing.handed, false, "a missing predecessor handoff is withheld");
  eq(missing.report.handoff, "missing", "  and reported as missing");
  writeFileSync(handoffFile, original);

  // A predecessor sealed only now (the spawn call that ran it died, nobody ran --submissions) is
  // sealed at handoff and the late seal is reported: the tamper window was open until this moment.
  delete pin.seals["1:c1"];
  const late = decide();
  eq(late.report.seal, "late", "a predecessor first seen at handoff is reported as sealed late");
  eq(late.handed, true, "  and is still handed over");
  eq(late.report.evidence, "verified", "  with its evidence verified against the seal just taken");
  eq(pin.seals["1:c1"].sealedBy, "handoff", "  and the pin records that the handoff took the seal");

  rmSync(path.join(seatDir(1, "c1"), "evidence1-c1.md.done"), { force: true });
  same(decide(), { handed: false, report: { handoff: "no_predecessor" } }, "a predecessor that never submitted is no predecessor");
  writeFileSync(path.join(seatDir(1, "c1"), "evidence1-c1.md.done"), "");

  // ---- size and shape: oversize and malformed handoffs are withheld by name at the boundary
  const oversizeDir = seatDir(3, "c1");
  const body = "# Handoff — round 3, seat C1\n\n### [R3-C1-01] Big\n- Status: open\n";
  submit(3, "c1", body + "x".repeat(H.HANDOFF_MAX_BYTES - Buffer.byteLength(body)));
  eq(H.inspectHandoffFile(dir, 3, "c1", seatCfg).status, "ok", `a handoff of exactly ${H.HANDOFF_MAX_BYTES} bytes is ok`);
  writeFileSync(path.join(oversizeDir, "R3-C1-handoff.md"), body + "x".repeat(H.HANDOFF_MAX_BYTES - Buffer.byteLength(body) + 1));
  eq(H.inspectHandoffFile(dir, 3, "c1", seatCfg).status, "oversize", "one byte more is oversize");
  pin.seals["3:c1"] = H.buildSeal(dir, 3, "c1", pin, "submissions");
  eq(pin.seals["3:c1"].handoffStatus, "oversize", "  the seal records oversize");
  const oversized = H.predecessorHandoff({ dir, round: 4, seat: "c1", pin });
  eq(oversized.handed, false, "  and an oversize handoff is withheld from the successor");
  eq(oversized.report.handoff, "oversize", "  by name");
  writeFileSync(path.join(oversizeDir, "R3-C1-handoff.md"), "Notes without the heading\n### [R3-C1-01] Big\n");
  delete pin.seals["3:c1"];
  pin.seals["3:c1"] = H.buildSeal(dir, 3, "c1", pin, "submissions");
  eq(pin.seals["3:c1"].handoffStatus, "malformed", "a handoff without the heading seals as malformed");
  eq(H.predecessorHandoff({ dir, round: 4, seat: "c1", pin }).report.handoff, "malformed", "  and is withheld by name");

  // ---- the never-delete rule at the successor's seal: every id handed at launch must still be
  // present, and every recurring item must carry this round's check mark
  pin.handoffs["2:c1"] = { from: "round-1/c1/R1-C1-handoff.md", sha: seal1.handoff, items: seal1.items };
  submit(2, "c1", HANDOFF);
  const seal2 = H.buildSeal(dir, 2, "c1", pin, "await");
  same(seal2.baseline, ["R1-C1-01", "R1-C1-02", "R1-C1-03"], "the successor's seal compares against what it was handed");
  same(seal2.dropped, [], "a handoff carrying every handed item drops nothing");
  same(seal2.unchecked, ["R1-C1-03"], "a recurring item without an R2 mark is unchecked");
  same(seal2.violations, ["recurring_unchecked"], "  which is a violation by name");
  same(H.handoffReport(seal2), { status: "ok", items: 4, violations: ["recurring_unchecked"], unchecked: 1 }, "  reported as a count");
  writeFileSync(path.join(seatDir(2, "c1"), "R2-C1-handoff.md"), HANDOFF.replace(/### \[R1-C1-02\][\s\S]*?\n\n/, "").replace("- Checks: R1 checked\n", "- Checks: R1 checked, R2 checked\n"));
  const pruned = H.buildSeal(dir, 2, "c1", pin, "await");
  same(pruned.dropped, ["R1-C1-02"], "a handoff that lost a handed item names the loss");
  same(pruned.violations, ["items_dropped"], "  as an items_dropped violation");
  same(H.handoffReport(pruned), { status: "ok", items: 3, violations: ["items_dropped"], dropped: 1 }, "  reported as a count, never as item text");
  delete pin.handoffs["2:c1"];
  const noBaseline = H.buildSeal(dir, 2, "c1", pin, "await");
  same(noBaseline.violations, [], "with nothing handed at launch there is no superset to check");
  eq(noBaseline.baseline, null, "  and the seal says so");

  rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- committee: launch preparation clears a dead generation's residue

section("committee — a relaunched seat starts without a dead generation's seal or handoff");
{
  const s = src("committee/spawn-round.mjs");
  const dir = path.join(os.tmpdir(), "runner-test-launch-prep");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(path.join(dir, "round-2", "c1"), { recursive: true });
  const stale = path.join(dir, "round-2", "c1", "R2-C1-handoff.md");
  writeFileSync(stale, "# Handoff — round 2, seat C1\n### [R2-C1-01] Written by a member that was stopped before its sentinel\n");
  let reserved = null;
  let decided = null;
  const prepareLaunch = new Function(
    "guardSeat",
    "mkdirSync",
    "existsSync",
    "unlinkSync",
    "path",
    "seatKey",
    "handoffPath",
    "predecessorHandoff",
    "reserveLaunch",
    `${lift(s, "prepareLaunch")}; return prepareLaunch;`,
  )(
    async () => null,
    mkdirSync,
    existsSync,
    (await import("node:fs")).unlinkSync,
    path,
    (round, seat) => `${round}:${seat}`,
    (d, round, seat) => path.join(d, `round-${round}`, seat, `R${round}-${seat.toUpperCase()}-handoff.md`),
    (args) => { decided = args; return { handed: true, report: { evidence: "verified", handoff: "handed" } }; },
    (args) => { reserved = args; return { nonce: "n", labels: ["seat=c1"] }; },
  );
  const pin = { agents: {}, reservations: {}, seals: { "2:c1": { evidence: "stale" } }, handoffs: { "2:c1": { items: ["stale"] } } };
  const prepared = await prepareLaunch({ dir, judgement: 1, round: 2, seat: "c1", pin });
  check(!existsSync(stale), "a dead generation's handoff does not survive into the next");
  check(!("2:c1" in pin.seals), "a seal for a seat that is not submitted is residue and is cleared");
  check(!("2:c1" in pin.handoffs), "  and so is its handed-baseline record");
  check(decided && decided.round === 2 && decided.seat === "c1", "the handoff decision runs for the seat being launched");
  check(reserved && reserved.pin === pin, "the reservation is taken on the same pin, after the decision");
  eq(prepared.launch.handoff, true, "the launch carries the handed flag to the prompt builder");
  check(JSON.stringify(prepared.predecessor) === JSON.stringify({ evidence: "verified", handoff: "handed" }), "the launch report is passed back for the seat result");
  rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- committee: the round cap is enforced by the runner, by name

// Until this section existed, `--round 99` passed every argument check, created round-99/c1 and
// round-99/c2, reserved both seats, and reached the launch bridge. The guide said the cap was
// enforced by code; it was prose. These run the real runner as a child, with a throwaway home that
// has no launch bridge and a fake paseo CLI on PASEO_CLI, so a gate that fails to fire produces a
// named bridge failure rather than an agent.
section("committee — the runner refuses a round above the cap, an incomplete previous round, and a missing document, before touching disk");
{
  const root = path.join(os.tmpdir(), `runner-test-round-cap-${process.pid}-${Date.now()}`);
  const home = path.join(root, "home");
  const judgementDir = path.join(root, "judgements", "judgement-001");
  const seatsFile = path.join(root, "seats.json");
  const binDir = path.join(root, "bin");
  try {
    mkdirSync(path.join(home, "lib"), { recursive: true });
    mkdirSync(judgementDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    // The transport only: without paseo-fast-launch.mjs beside it, any launch path ends in the
    // named fast_bridge_unavailable failure before a daemon is contacted.
    copyFileSync(path.join(TEST_ROOTS.committeeHome, "lib", "paseo-transport.mjs"), path.join(home, "lib", "paseo-transport.mjs"));
    writeFileSync(path.join(binDir, "paseo.cmd"), "@echo []\r\n");
    writeFileSync(path.join(binDir, "paseo"), "#!/bin/sh\necho []\n", { mode: 0o755 });
    const fakePaseo = path.join(binDir, process.platform === "win32" ? "paseo.cmd" : "paseo");
    const seats = (extra) => writeFileSync(seatsFile, JSON.stringify({ c1: { provider: "codex" }, c2: { provider: "claude" }, ...extra }));
    // Three layers keep a gate that fails to fire from ever reaching a daemon: the child's home is
    // the throwaway root, so no member skill is installed for any provider and a seat that reaches
    // the launch refuses member_skill_missing first; the throwaway lib has no bridge file, so a
    // launch that somehow passed that ends in fast_bridge_unavailable; and PASEO_CLI names a fake
    // that answers every listing with an empty array.
    const childEnv = {
      ...process.env,
      HOME: root,
      USERPROFILE: root,
      COMMITTEE_HOME: home,
      COMMITTEE_SEATS: seatsFile,
      PASEO_CLI: fakePaseo,
      COMMITTEE_STAGGER_MS: "0",
    };
    const runner = (args, env = {}) => {
      const res = spawnSync(process.execPath, [TEST_ROOTS.committeeRunner, "--dir", judgementDir, "--judgement", "1", ...args], {
        cwd: TEST_ROOTS.tests,
        encoding: "utf8",
        env: { ...childEnv, ...env },
      });
      let parsed = null;
      try {
        parsed = JSON.parse(res.stdout.trim());
      } catch {
        /* reported by the failing check */
      }
      return { code: res.status, parsed, out: `${res.stdout}${res.stderr}`.trim().slice(0, 400) };
    };
    const refusal = (args, reason, label) => {
      const { code, parsed, out } = runner(args);
      check(parsed && parsed.reason === reason, label, parsed && parsed.reason === reason ? "" : parsed ? JSON.stringify(parsed).slice(0, 400) : out);
      eq(code, 1, `${label}: exits non-zero`);
      return parsed;
    };
    const submit = (r, seat) => {
      mkdirSync(path.join(judgementDir, `round-${r}`, seat), { recursive: true });
      writeFileSync(path.join(judgementDir, `round-${r}`, seat, `evidence${r}-${seat}.md`), `# Evidence\n\nReal.\n`);
      writeFileSync(path.join(judgementDir, `round-${r}`, seat, `evidence${r}-${seat}.md.done`), "");
    };
    const document = (r) => {
      mkdirSync(path.join(judgementDir, `round-${r}`), { recursive: true });
      writeFileSync(path.join(judgementDir, `round-${r}`, `document-${r}.md`), `# Round ${r}\n`);
    };

    // Shape first: a round that is not a positive integer is a bad argument in every round-taking
    // mode, before any file or pin is touched.
    seats({});
    for (const bad of ["0", "abc", "-1", "1.5"]) {
      refusal(["--round", bad, "--submissions"], "bad_argument", `--round ${bad} is refused as a bad argument`);
    }
    check(!existsSync(path.join(home, "pins")), "a bad round argument creates no pin");

    // A malformed cap is refused where a malformed fast flag is, by the same reason.
    seats({ maxRounds: "4" });
    refusal(["--round", "1"], "seats_config_invalid", "a string maxRounds is refused as seats_config_invalid");
    seats({ maxRounds: 11 });
    refusal(["--round", "1"], "seats_config_invalid", "a cap above ten is refused as seats_config_invalid");
    check(!existsSync(path.join(home, "pins")), "a refused config creates no pin");

    // The cap itself. Round 5 against a cap of 4 is refused by name and leaves no directory.
    seats({ maxRounds: 4 });
    const above = refusal(["--round", "5"], "round_above_cap", "round 5 above cap 4 is refused by name");
    check(/cap of 4/.test(String(above && above.message)), "  and the refusal states the cap in force", above && above.message);
    check(!existsSync(path.join(judgementDir, "round-5")), "  and creates no round-5 directory");
    // Round 4 is inside the cap: it passes the cap gate and is refused by the NEXT gate instead,
    // which proves the cap check let it through without launching anything.
    refusal(["--round", "4"], "previous_round_incomplete", "round 4 inside cap 4 passes the cap and is refused because round 3 has not been sealed");
    check(!existsSync(path.join(judgementDir, "round-4")), "  and creates no round-4 directory");
    submit(3, "c1");
    refusal(["--round", "4"], "previous_round_incomplete", "one sealed seat is a partial, and a partial is not a round");
    submit(3, "c2");
    refusal(["--round", "4"], "round_document_missing", "with round 3 sealed, round 4 is refused only for its missing document");
    document(4);
    writeFileSync(path.join(judgementDir, "round-4", "document-4.md"), "   \n");
    refusal(["--round", "4"], "round_document_missing", "an empty round document is a missing one");

    // Gate refusals never pin: every call above was refused before the pin, so nothing is frozen
    // yet. The first call that gets past the gates freezes the cap — here a --submissions seal of
    // the evidence that submit() wrote, the same path a real judgement takes after round 1 launches.
    // Lowering the file to 3 afterwards must not lower this judgement's cap.
    const pinFile = path.join(home, "pins", "judgements", "judgement-001.json");
    check(!existsSync(pinFile), "gate refusals wrote no pin", pinFile);
    // Round 1 has only the cap gate and the document gate in front of it, and touches no other
    // round on the way in — so a round-1 spawn with a real document is the cleanest "past the
    // gates" call available here. Its seats answer per seat (already sealed, or no member skill
    // to launch); the whole-call shape does not matter, the pin does.
    document(1);
    const pastGates = runner(["--round", "1"]);
    check(pastGates.parsed && pastGates.parsed.seats && pastGates.parsed.seats.c1, "a round-1 spawn with a real document gets past every gate into the seat loop", JSON.stringify(pastGates.parsed));
    check(existsSync(pinFile), "  and passing the gates is what pinned the judgement", pinFile);
    eq(JSON.parse(readFileSync(pinFile, "utf8")).maxRounds, 4, "  with the cap frozen in it");
    seats({});
    refusal(["--round", "4"], "round_document_missing", "an existing pin's cap of 4 beats a seat file that now says 3 (round 4 still passes the cap gate)");
    const raised = JSON.parse(readFileSync(pinFile, "utf8"));
    raised.maxRounds = 6;
    writeFileSync(pinFile, JSON.stringify(raised, null, 2));
    refusal(["--round", "5"], "previous_round_incomplete", "a pin raised to 6 admits round 5 (refused by the next gate, round 4 being unsealed)");
    raised.maxRounds = "6";
    writeFileSync(pinFile, JSON.stringify(raised, null, 2));
    refusal(["--round", "5"], "pin_max_rounds_invalid", "a hand-corrupted pin cap is refused by name");
    raised.maxRounds = 6;
    writeFileSync(pinFile, JSON.stringify(raised, null, 2));

    // The diagnostic modes answer for any positive round, and report the cap in force.
    const submissions = runner(["--round", "3", "--submissions"]);
    eq(submissions.code, 0, "--submissions answers for a round inside the cap");
    eq(submissions.parsed && submissions.parsed.maxRounds, 6, "  and reports the pinned cap");
    eq(submissions.parsed && submissions.parsed.seats.c1.status, "submitted", "  with the seat states");
    check(submissions.parsed && submissions.parsed.seats.c1.handoff && submissions.parsed.seats.c1.handoff.status === "missing", "  and seals each submitted seat, reporting its missing handoff", JSON.stringify(submissions.parsed && submissions.parsed.seats.c1));
    eq(runner(["--round", "99", "--submissions"]).code, 0, "--submissions still answers for a round above the cap: it opens nothing");
    const sealed = JSON.parse(readFileSync(pinFile, "utf8"));
    check(sealed.seals && sealed.seals["3:c1"] && sealed.seals["3:c1"].sealedBy === "submissions", "the seal lives in the pin, taken by the submissions path", JSON.stringify(sealed.seals));
    // Sealed evidence that later changes is refused before the next round launches anything.
    document(4);
    appendFileSync(path.join(judgementDir, "round-3", "c1", "evidence3-c1.md"), "\nEdited after the seal.\n");
    refusal(["--round", "4"], "previous_evidence_changed", "evidence changed after its seal refuses the next round by name");
    check(!existsSync(path.join(judgementDir, "round-4", "c1")), "  before any seat directory is created");

    // Absent key: a fresh judgement pins the default of 3, and the refusal says so.
    const fresh = path.join(root, "judgements", "judgement-002");
    mkdirSync(fresh, { recursive: true });
    seats({});
    const freshRun = spawnSync(process.execPath, [TEST_ROOTS.committeeRunner, "--dir", fresh, "--judgement", "2", "--round", "4"], {
      cwd: TEST_ROOTS.tests,
      encoding: "utf8",
      env: childEnv,
    });
    const freshParsed = (() => { try { return JSON.parse(freshRun.stdout.trim()); } catch { return null; } })();
    eq(freshParsed && freshParsed.reason, "round_above_cap", "with no maxRounds key the cap is 3, so round 4 is refused");
    // A refused call leaves no trace. The first version pinned on entry, so this very refusal froze
    // the cap for the judgement: an operator who raised maxRounds after an Arbiter's mistaken early
    // call found the old cap kept, and the guide's "nothing on disk has changed" was false.
    check(!existsSync(path.join(home, "pins", "judgements", "judgement-002.json")), "  and the refused call wrote no pin — the cap is frozen only when round 1 launches");

    // The control for every refusal above: a round that passes every gate reaches the seat loop
    // and is refused per seat as member_skill_missing by the throwaway home, before any stagger,
    // bridge, or daemon. If this ever reports anything else, the safety layering has changed.
    mkdirSync(path.join(fresh, "round-1"), { recursive: true });
    writeFileSync(path.join(fresh, "round-1", "document-1.md"), "# Round 1\n");
    const control = spawnSync(process.execPath, [TEST_ROOTS.committeeRunner, "--dir", fresh, "--judgement", "2", "--round", "1"], {
      cwd: TEST_ROOTS.tests,
      encoding: "utf8",
      env: childEnv,
    });
    const controlParsed = (() => { try { return JSON.parse(control.stdout.trim()); } catch { return null; } })();
    check(
      controlParsed && controlParsed.result === "failure" && controlParsed.seats.c1.status === "member_skill_missing" && controlParsed.seats.c2.status === "member_skill_missing",
      "a round that passes every gate is refused per seat as member_skill_missing under the throwaway home — the launch path is never reached",
      controlParsed ? JSON.stringify(controlParsed).slice(0, 400) : `${control.stdout}${control.stderr}`.slice(0, 400),
    );
    eq(controlParsed && controlParsed.maxRounds, 3, "  and a spawn result carries the cap in force");

    // --submissions with no pin at all leaves no pin behind: it must never read the seat config.
    const home2 = path.join(root, "home2");
    mkdirSync(path.join(home2, "lib"), { recursive: true });
    copyFileSync(path.join(TEST_ROOTS.committeeHome, "lib", "paseo-transport.mjs"), path.join(home2, "lib", "paseo-transport.mjs"));
    const noPin = spawnSync(process.execPath, [TEST_ROOTS.committeeRunner, "--dir", judgementDir, "--judgement", "1", "--round", "3", "--submissions"], {
      cwd: TEST_ROOTS.tests,
      encoding: "utf8",
      env: { ...childEnv, COMMITTEE_HOME: home2, COMMITTEE_SEATS: path.join(root, "absent-seats.json") },
    });
    eq(noPin.status, 0, "--submissions without a pin still answers");
    check(!existsSync(path.join(home2, "pins")), "  and creates no pin (it never reads the seat config)");
    check(!("maxRounds" in (JSON.parse(noPin.stdout.trim()) || {})), "  and reports no cap it could not know");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- committee: the member skill carries the handoff protocol

// The prompt never says how to write a handoff; the installed skill does. So the skill text is the
// contract, and these pin the parts of it the runner's checks depend on.
section("committee — the member skill states the handoff protocol");
{
  const member = src("committee-member/SKILL.md");
  check(/R<round>-<SEAT>-handoff\.md/.test(member), "the member skill names the handoff file by its exact pattern");
  check(/before (you create|creating) the sentinel/i.test(member) || /then the sentinel/i.test(member), "the member skill orders the handoff before the sentinel");
  check(/re-verif/i.test(member), "the member skill tells a successor to re-verify before relying");
  check(/never delete|nothing .* is (ever )?deleted|is never deleted/i.test(member), "the member skill states the never-delete rule");
  check(/recurring/.test(member) && /checked/.test(member), "the member skill defines recurring items and their per-round check mark");
  check(/### \[R1-C1-01\]/.test(member), "the member skill pins the item format with an example heading");
  check(/omit every provider, model, and vendor name/i.test(member), "the member skill extends the blinding rule to the handoff");
  check(/backticks/i.test(member), "the member skill tells members to quote cited identifiers so the scan reads them as citations");
  check(/64 KB|64 KiB|65536/.test(member), "the member skill states the size cap the runner enforces");
  check(/start from the document\s+alone/i.test(member) && /no handoff was handed/i.test(member), "the member skill tolerates a missing predecessor, and says the runner never names an unverified one");
}

// ---------------------------------------------------------------- committee: the Arbiter guide tells the truth about the cap

// The guide said "Maximum of three rounds | Code" while nothing enforced it. These pin the rows
// and sentences that make the guide true, the convergence rule the operator asked for, and the
// vocabulary the runner now answers with, so a guide edit cannot quietly reopen the gap.
section("committee — the Arbiter guide states the enforced cap, the convergence rule, and the handoff vocabulary");
{
  const arbiter = src("committee/SKILL.md");
  check(/\| Maximum of `maxRounds` rounds[^|]*\| Runner/.test(arbiter), "the transitions table says the runner enforces the cap");
  check(!/\| Maximum of three rounds\s+\| Code/.test(arbiter), "the false 'enforced by Code' row is gone");
  check(/nothing\s+enforced it/i.test(arbiter), "the guide records that the old claim was false, in one sentence");
  check(/round_above_cap/.test(arbiter), "the guide names the runner's cap refusal");
  check(/previous_round_incomplete/.test(arbiter) && /round_document_missing/.test(arbiter) && /previous_evidence_changed/.test(arbiter), "the guide names the other spawn-time refusals");
  check(/`maxRounds`.*only way the Arbiter knows it/s.test(arbiter), "the guide says the result field is the only way the Arbiter learns the cap");
  check(!/After R3, do not open another round/.test(arbiter), "the fixed-R3 close is gone");
  check(/## Rounds 3 to the cap/.test(arbiter), "rounds 3 to the cap are narrowing rounds");
  check(/only if the previous round moved something/.test(arbiter), "  opened only on movement");
  check(/## Ending the judgement/.test(arbiter), "the guide has a convergence section");
  check(/no material disagreement remains/i.test(arbiter), "  ending on agreement by the existing disagreement definition");
  check(/\*\*Modularity\*\*[\s\S]*\*\*Simplicity\*\*/.test(arbiter), "  settling code-approach disputes by modularity, then simplicity");
  check(/apply to code questions only/.test(arbiter), "  and only for code questions — facts are settled by evidence");
  check(/violating the protocol/.test(arbiter), "  an Arbiter re-rounding a rule-settleable dispute is called a violation");
  check(/Rounds: 2 of 3/.test(arbiter) && /Decided by:/.test(arbiter), "the verdict template carries the round count and the decided-by line");
  check(/does not adjudicate from/.test(arbiter), "the guide says the Arbiter does not adjudicate from handoffs");
  check(/handoffs are not among what\s+the Arbiter reads/i.test(arbiter), "  and that handoffs are not among what it reads between rounds");
  check(/c1\/R1-C1-handoff\.md/.test(arbiter) && /c2\/R1-C2-handoff\.md/.test(arbiter), "the tree shows both handoff files");
  check(/only to that member/.test(arbiter), "the guide says a handoff goes only to the same seat's successor");
  check(/is not the decision ledger/i.test(arbiter), "the guide carves the handoff out of the decision-ledger prohibition");
  check(/names_provider/.test(arbiter) && /items_dropped/.test(arbiter) && /recurring_unchecked/.test(arbiter), "the guide names every handoff violation the runner can report");
  check(/Do not open the handoff to see what matched/.test(arbiter), "  and tells the Arbiter not to open a violating handoff");
  check(/never un-submits a seat/.test(arbiter), "a missing handoff never un-submits a seat");
  check(/seal: "late"/.test(arbiter), "the guide explains a late seal");
  check(/fifty-five minutes a round/.test(arbiter), "the guide names the driver's scaled judgement timeout");
  check(!/three-round cap/.test(arbiter), "no sentence still calls it the three-round cap");
}

// ---------------------------------------------------------------- orchestration: role prompt

section("orchestration — --notify tells the launching agent the role ended");
{
  const notifyCaller = new Function(
    "runPaseo",
    "process",
    `${lift(src("orchestration/run-role.mjs"), "notifyCaller")}; return notifyCaller;`,
  )(null, { env: {} });
  const sent = [];
  const run = async (args) => {
    sent.push(args);
    return { code: 0, out: "", err: "" };
  };
  const o = { role: "implementer", task: "t006", attempt: 1 };
  eq(await notifyCaller(o, { result: "success", status: "complete", output: "R/tasks/t006/result.md" }, { run, env: {} }),
    "no_caller", "a runner nobody launched has no one to tell");
  eq(await notifyCaller(o, { result: "success", status: "complete", output: "R/tasks/t006/result.md" }, { run, env: { PASEO_AGENT_ID: "orch-1" } }),
    "sent", "the launching agent is told");
  const args = sent[0] || [];
  check(args[0] === "send" && args[1] === "orch-1" && args.includes("steer") && args.includes("--no-wait"),
    "it steers the caller without waiting", args.join(" "));
  check(/implementer for t006 \(attempt 1\) finished: complete\. Output: R\/tasks\/t006\/result\.md/.test(args.at(-1)),
    "the message names the role, task, outcome and output", args.at(-1));
  await notifyCaller(o, { result: "failure", reason: "blocked_on_permission" }, { run, env: { PASEO_AGENT_ID: "orch-1" } });
  check(/failed: blocked_on_permission/.test(sent[1]?.at(-1) ?? ""), "a failure names its reason", sent[1]?.at(-1));
}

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
  const crossReview = rolePrompt({ ...base, role: "reviewer", out: "D:\\run-001\\review-2.md" });
  check(crossReview.includes(base.brief) && crossReview.includes("review-2.md"), "cross-review sees the shared brief and its own output");
  check(!crossReview.includes("review-1.md"), "cross-review prompt does not carry the first review");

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

  // The prompt used to travel as one command-line argument, and a real dispatch was refused at
  // 2056 characters against the old 2000-character transport ceiling. Every launch now rides the
  // payload-file bridge, where no transport limit bounds a prompt at all — which is exactly why
  // this budget stays: it is now the only thing that notices a prompt growing without bound.
  // Budget the prompt against realistic paths so the next addition fails here, where it is cheap,
  // instead of surfacing as an unreadably bloated dispatch in a live run. Raising this number is a
  // decision, not a fix — the room it buys is not free.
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
  check(["implementer", "reviewer", "finder"].every((role) => !/ponytail/i.test(rolePrompt({ ...base, role }))),
    "no role prompt mentions Ponytail");

  check(!/commit your change/i.test(rolePrompt({ ...base, role: "finder" })), "the read-only finder is not");
  // A reviewer fixes what it finds, so it commits its fix and is never told its work is read-only.
  const reviewer = rolePrompt({ ...base, role: "reviewer", worktree: "C:\\wt\\lively-otter" });
  check(/commit each fix/i.test(reviewer) && !/read-only work/i.test(reviewer), "the reviewer may fix and commits each fix");
}

// ---------------------------------------------------------------- orchestration: launch marker paths and liveness

section("orchestration - launch markers and ambiguous liveness");
{
  const s = src("orchestration/run-role.mjs");
  const markerSource = [lift(s, "attemptSuffix"), lift(s, "roundSuffix"), lift(s, "agentMarkerPath")].join("\n");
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
  eq(agentMarkerPath(d, "t001", "reviewer", false, 2, 3), path.join(d, "tasks", "t001", ".agent-reviewer-1-a2-r3"), "a later review round has its own marker");
  eq(agentMarkerPath(d, "t001", "reviewer", true, 1, 2), path.join(d, "tasks", "t001", ".agent-reviewer-2"), "review-2's usual round keeps its marker");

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
    `${lift(s, "attemptSuffix")}; ${lift(s, "roundSuffix")}; ${lift(s, "outputPath")}; return outputPath;`,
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
  // Reviewers that fix hand the work back and forth; each reviewer's usual round keeps the plain
  // name, every other round carries its number.
  eq(outputPath(d, "reviewer", "t001", false, 1, 1), path.join(d, "tasks", "t001", "review-1.md"), "review-1 in round 1 keeps its name");
  eq(outputPath(d, "reviewer", "t001", true, 1, 2), path.join(d, "tasks", "t001", "review-2.md"), "review-2 in round 2 keeps its name");
  eq(outputPath(d, "reviewer", "t001", false, 2, 3), path.join(d, "tasks", "t001", "review-1-a2-r3.md"), "a later round carries its number");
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
  const workspaceCwd = "C:\\Users\\Ada\\.paseo\\worktrees\\probe\\probe-pre-1";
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
    "lastJsonObject",
    `${identitySource}; return resolveWorkspaceIdentity;`,
  )(path, fakePaseo, TRANSPORT.lastJsonObject);
  const fakeLaunch = await fakePaseo(["run", "--json"]);
  check(!fakeLaunch.out.includes("Created workspace") && fakeLaunch.err.includes("Created workspace"), "the fake launch puts JSON on stdout and the preamble on stderr");
  const resolvedFromStderr = await resolveWorkspaceIdentity(fakeLaunch, workspaceCwd);
  sameJson(
    resolvedFromStderr,
    { ok: true, workspaceId: "wks-live", branch: "probe-pre-1", cwd: workspaceCwd },
    "stderr-only launch preamble still resolves workspace identity as a fallback",
  );

  // The bridge emits no preamble at all: the workspace id rides the run result JSON, and the
  // branch is the slug the runner itself chose. The id must still be verified against
  // `workspace ls --json` exactly as the preamble id always was — the structured id is trusted no
  // further than the textual one.
  const bridgeLaunch = {
    code: 0,
    out: JSON.stringify({ agentId: "agent-live", status: "running", provider: "codex", cwd: workspaceCwd, title: "T", workspaceId: "wks-live", created: true }),
    err: "",
  };
  sameJson(
    await resolveWorkspaceIdentity(bridgeLaunch, workspaceCwd, { branch: "probe-pre-1" }),
    { ok: true, workspaceId: "wks-live", branch: "probe-pre-1", cwd: workspaceCwd },
    "a bridge result's workspaceId resolves identity with no preamble anywhere",
  );
  const mismatchedBridgeLaunch = {
    ...bridgeLaunch,
    out: JSON.stringify({ agentId: "agent-live", status: "running", provider: "codex", cwd: workspaceCwd, title: "T", workspaceId: "wks-other", created: true }),
  };
  sameJson(
    await resolveWorkspaceIdentity(mismatchedBridgeLaunch, workspaceCwd, { branch: "probe-pre-1" }),
    { ok: false, reason: "workspace_unresolved", detail: "preamble_id_mismatch" },
    "a bridge workspaceId that workspace ls does not confirm is refused, not trusted",
  );
  sameJson(
    await resolveWorkspaceIdentity({ code: 0, out: JSON.stringify({ agentId: "agent-live", cwd: workspaceCwd }), err: "" }, workspaceCwd, { branch: "probe-pre-1" }),
    { ok: false, reason: "workspace_unresolved", detail: "preamble_unparseable" },
    "a result with neither workspaceId nor preamble stays unresolved by name",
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
  const exact = workspaceIdentityFromRows(rows, preamble, "C:\\Users\\Ada\\.paseo\\worktrees\\0mvi3vnk\\probe-f001-x");
  check(exact.ok && exact.workspaceId === preamble.workspaceId, "captured workspace ls fixture matches the exact cwd");
  const normalized = workspaceIdentityFromRows(rows, preamble, " c:/USERS/Ada/.paseo/worktrees/0mvi3vnk/probe-f001-x/\r\n");
  check(normalized.ok, "cwd matching normalizes case, separators, trailing slash, and newlines");
  const noMatch = workspaceIdentityFromRows(rows, preamble, "C:\\Users\\Ada\\.paseo\\worktrees\\0mvi3vnk\\missing");
  sameJson(noMatch, { ok: false, reason: "workspace_unresolved", detail: "cwd_not_listed" }, "cwd with no fixture match is an error");
  const ambiguousRows = [...rows, { ...rows[1], workspaceId: "wks_duplicate" }];
  sameJson(
    workspaceIdentityFromRows(ambiguousRows, preamble, rows[1].cwd),
    { ok: false, reason: "workspace_ambiguous", detail: "2_cwd_matches" },
    "two exact cwd matches are ambiguous",
  );
}

// ---------------------------------------------------------------- orchestration: shell guards, payloads, and cleanup warning surface

section("orchestration ??liveness shell guard, workspace warnings, and launch payloads");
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

  // Launches build a bridge payload, never a CLI vector: the workspace keys ride the payload
  // object and no argument ever crosses a shell on the way to a launch.
  check(/workspace: recordedWorkspace\.workspaceId/.test(s), "rework payload carries the recorded workspace id");
  check(/worktreeSlug: worktreeBranch/.test(s) && /newBranch: worktreeBranch/.test(s) && /newWorkspace: "worktree"/.test(s), "first implementer payload carries slug, branch, and worktree keys");
  check(
    /o\.role === "implementer" && o\.worktree\s*\?[\s\S]*?: o\.role === "implementer" && o\.attempt > 1 && recordedWorkspace\s*\?/.test(s),
    "rework and worktree payloads are mutually exclusive branches",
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
  const familyOf = { "claude-school": "claude", "codex-sub": "codex" };
  const T = { providerFamily: (id) => familyOf[id] || id };
  const loopConfigModeError = new Function("T", `${modeSource}; return loopConfigModeError;`)(T);
  eq(
    loopConfigModeError({
      arbiter: { provider: "claude-school", mode: "bypassPermissions" },
      orchestrator: { provider: "codex-sub", mode: "full-access" },
    }),
    null,
    "a provider profile runs its base provider's noninteractive mode",
  );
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
  const previous = Object.fromEntries([...callerKeys, "ARBITER_LOOP_LOG"].map((key) => [key, process.env[key]]));
  let problemLog = null;
  let planLog = null;
  try {
    for (const key of callerKeys) process.env[key] = "caller-" + key;
    delete process.env.ARBITER_LOOP_LOG;
    problemLog = relaunchDetached(["--problem", "C:\\problem.md", "--detach"]).log;
    // A detached chain that fails at launch has nowhere else to say so, and the log path used to be
    // read as argv[indexOf("--problem") + 1]. With --problem absent that indexOf returns -1 and the
    // expression resolves to argv[0], so a plan chain would have written its only failure record to
    // a file literally named "--detach.log" in whatever directory the caller happened to be in.
    planLog = relaunchDetached(["--detach", "--from-plan", "C:\\plan.md"]).log;
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  check(!!spawnOptions && callerKeys.every((key) => !(key in spawnOptions.env)), "detached stages scrub all caller PASEO binding keys");
  eq(problemLog, "C:\\problem.md.log", "a detached chain logs beside its problem file");
  eq(planLog, "C:\\plan.md.log", "a detached plan chain logs beside its plan, not beside argv[0]");
  const transportSource = readFileSync(TEST_ROOTS.transport, "utf8");
  check(/env:\s*process\.env/.test(transportSource), "runPaseo continues to inherit the caller environment");

  if (!IS_REPOSITORY_LAYOUT) {
    console.log("SKIP  plugin-vector checks (no committee-plugin source in deployed layout)");
  } else {
    const pluginPath = path.join(path.dirname(REPO_MARKER), "committee-plugin", "server", "committee.ts");
    const pluginSource = readFileSync(pluginPath, "utf8");
    const start = pluginSource.indexOf("export async function startLoopImpl");
    const end = pluginSource.indexOf("\n  child.unref()", start);
    const startVector = pluginSource.slice(start, end);
    const flags = [...startVector.matchAll(/"(--[a-z-]+)"/g)].map((match) => match[1]);
    const same = (got, want, label) => check(JSON.stringify(got) === JSON.stringify(want), label, JSON.stringify(got));
    same(flags, ["--problem", "--repo", "--project", "--max-judgements"], "plugin start vector has exactly four chain flags");
    check(!startVector.includes("--from-judgement"), "plugin start vector has no adoption flag");
    // Deliberate, not an omission: Route C is CLI/skill-invoked only. The old branch shipped a
    // Start-tab button that passed a flag older deployed drivers do not have — a button whose only
    // effect on that driver is `bad_argument` — and the operator does not use that surface.
    check(!startVector.includes("--from-plan"), "plugin start vector has no plan flag: Route C is CLI/skill-invoked only");
  }

  const worktreeRepo = path.join(os.homedir(), ".paseo", "worktrees", "generated-project");
  const guarded = await DRIVER.runChain({ problem: "unused", repo: worktreeRepo, maxJudgements: 1 }, { runStage: async () => ({ ok: true }) });
  eq(guarded.reason, "repo_inside_paseo_worktrees", "entry guard refuses a worktree as the repository");
}

// ---------------------------------------------------------------- loop: the CLI's own argument refusals

// `plan_and_problem_conflict` and `plan_unsafe` live in `main()`, which no test imported: the whole
// conflict block could be deleted and every suite still passed, exit 0. SKILL.md calls that refusal
// the point of the flag — a flag that accepts a value and changes nothing is the bug the entrance
// was added to fix — so it is exercised through the real entry point, the way a caller meets it:
// argv in, a JSON reason and an exit code out. (runChain refuses the same two conflicts by name,
// and test-reopen.mjs drives those; this is the other half of "through BOTH runChain and main()".)
//
// The child is pointed at a throwaway COMMITTEE_HOME whose loop.json fails the noninteractive-mode
// gate, and at a throwaway repository under the OS temp directory. That is deliberate, not
// decoration: `--from-plan` with a guard deleted would otherwise reach `runChain` and launch a real
// orchestrator. The mode gate runs after every check below and before the chain, so nothing this
// child can do spawns an agent, and the assertion at the end proves no chain tree was created.
section("loop — the CLI refuses conflicting and uncarriable plan arguments");
{
  const home = mkdtempSync(path.join(os.tmpdir(), "loop-cli-guard-"));
  const docs = path.join(home, "docs");
  mkdirSync(path.join(home, "lib"), { recursive: true });
  for (const file of ["paseo-transport.mjs", "paseo-fast-launch.mjs", "fast-launch-protocol.mjs"]) {
    copyFileSync(path.join(TEST_ROOTS.committeeHome, "lib", file), path.join(home, "lib", file));
  }
  writeFileSync(
    path.join(home, "loop.json"),
    JSON.stringify({
      arbiter: { provider: "claude", model: "claude-opus-5", mode: "acceptEdits" },
      orchestrator: { provider: "claude", model: "claude-opus-5", mode: "acceptEdits" },
    }),
  );
  const repo = path.join(home, "repo");
  mkdirSync(repo, { recursive: true });
  const plan = path.join(home, "plan.md");
  writeFileSync(plan, "# Plan\n\nSplit the scheduler.\n");
  const problem = path.join(home, "problem.md");
  writeFileSync(problem, "# Problem\n\nThe scheduler is one function.\n");

  const cli = (args) => {
    const res = spawnSync(process.execPath, [TEST_ROOTS.driver, ...args], {
      encoding: "utf8",
      env: { ...process.env, COMMITTEE_HOME: home, COMMITTEE_DOCS: docs, COMMITTEE_SEATS: path.join(home, "seats.json") },
    });
    const json = /\{[\s\S]*\}\s*$/.exec(res.stdout || "");
    let parsed = null;
    try {
      parsed = json ? JSON.parse(json[0]) : null;
    } catch {
      /* the raw output is reported by the failing check */
    }
    return { code: res.status, parsed, out: `${res.stdout}${res.stderr}`.trim().slice(0, 400) };
  };

  const refusal = (args, reason, label) => {
    const { code, parsed, out } = cli(args);
    check(parsed && parsed.reason === reason, label, parsed ? JSON.stringify(parsed) : out);
    check(code === 1, `${label}: exits non-zero`, `exit ${code}`);
  };

  refusal(
    ["--from-plan", plan, "--problem", problem, "--repo", repo],
    "plan_and_problem_conflict",
    "a plan and a problem together are refused",
  );
  refusal(
    ["--from-plan", plan, "--from-judgement", path.join(home, "judgement-001"), "--repo", repo],
    "plan_and_judgement_conflict",
    "a plan and an adopted judgement together are refused",
  );
  refusal(
    ["--from-plan", path.join(home, "plan\nunsafe.md"), "--repo", repo],
    "plan_unsafe",
    "a plan path the command line cannot carry is refused",
  );
  // The control: the harness really does reach past the conflict checks into validation, so a green
  // result above is a refusal and not a broken invocation.
  refusal(["--from-plan", path.join(home, "absent.md"), "--repo", repo], "plan_missing", "a missing plan is refused");

  check(!existsSync(docs), "no refused invocation reached the chain", docs);
  writeFileSync(path.join(home, "loop.json"), JSON.stringify({
    arbiter: { provider: "claude", model: "claude-opus-5", mode: "bypassPermissions" },
    orchestrator: { provider: "claude", model: "claude-opus-5", mode: "bypassPermissions" },
    workflowSkills: {
      committee: { grillMe: true },
      orchestration: { grillMe: true },
      loop: { grillMe: true },
    },
  }));
  writeFileSync(path.join(home, "seats.json"), JSON.stringify({ maxRounds: 11 }));
  refusal(["--from-plan", plan, "--repo", repo], "seats_config_invalid",
    "a plan start with Grill-me enabled passes the preflight gate and reaches deadline validation");
  let stages = 0;
  const previousHome = process.env.COMMITTEE_HOME;
  const previousDocs = process.env.COMMITTEE_DOCS;
  try {
    process.env.COMMITTEE_HOME = home;
    process.env.COMMITTEE_DOCS = docs;
    const result = await DRIVER.runChain({ fromPlan: plan, repo, maxJudgements: 1, project: "FromPlanGrillTest" }, {
      runStage: async () => { stages++; return { ok: false, reason: "test-stop" }; },
    });
    eq(stages, 1, "runChain skips Grill-me preflight for a plan and reaches the Orchestrator stub");
    check(result.reason !== "grill_me_preflight_required", "runChain never requires an opening interview for a plan");
  } finally {
    if (previousHome === undefined) delete process.env.COMMITTEE_HOME;
    else process.env.COMMITTEE_HOME = previousHome;
    if (previousDocs === undefined) delete process.env.COMMITTEE_DOCS;
    else process.env.COMMITTEE_DOCS = previousDocs;
  }
  rmSync(home, { recursive: true, force: true });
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
  eq(
    alreadyAsked("재시도 횟수에 상한을 두는 게 맞나요?", ["재시도 횟수를 제한해야 하나요?"]),
    true,
    "a Korean question reworded with different particles is a repeat",
  );
  eq(
    alreadyAsked("로그 레벨 기본값을 debug로 바꿀까요?", ["재시도 횟수를 제한해야 하나요?"]),
    false,
    "an unrelated Korean question is not",
  );
  rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- loop: stage prompt budgets and the brake

// The driver's stage prompts used to be the longest thing this system put on a command line, and
// this section measured the full quoted launch vector against MAX_COMMAND_LINE. No launch crosses
// a command line any more — every stage rides the payload-file bridge, where nothing the transport
// owns bounds a prompt — so the ceiling checks are gone and every budget below is measured on the
// prompt text itself.
//
// The budgets stay, per stage, because the regression they catch is untouched by the transport
// change: a prompt that grows with the chain. Each escalation used to append a whole capped
// question to the next orchestrator prompt, and a chain died at its last stage, hours in, over the
// length of a sentence. The brake list now travels as a file in the run directory, so the prompt
// carries one absolute path and a count whether the chain has asked one question or fifty; these
// budgets are what notice if that growth ever comes back. They are per stage rather than one
// shared number for the same reason as before: the arbiter prompt is legitimately longer — it
// carries the ready-marker contract and the escalation seed — and a shared budget set at the
// arbiter's figure would hand the orchestrator hundreds of characters of unnoticed room. Raising
// any of them is a decision, not a fix, and no number below is written into a comment: every
// figure is printed by the check that measured it.
section("loop — each stage prompt fits its own budget, and the brake costs a path, not the questions");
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
  const stageSkills = new Function(`${lift(s, "stageSkills")}; return stageSkills;`)();
  const workflowSkillsError = new Function(`${lift(s, "workflowSkillsError")}; return workflowSkillsError;`)();
  const needsOpeningInterview = new Function(`${lift(s, "needsOpeningInterview")}; return needsOpeningInterview;`)();
  check(!needsOpeningInterview({ workflowSkills: { orchestration: { grillMe: true } } }),
    "legacy Orchestration Grill-me does not open an Arbiter interview");
  check(needsOpeningInterview({ workflowSkills: { committee: { grillMe: true } } }),
    "Committee Grill-me opens the first Arbiter interview");
  check(needsOpeningInterview({ workflowSkills: { loop: { grillMe: true } } }),
    "Loop Grill-me opens the first Arbiter interview");
  check(!needsOpeningInterview({ workflowSkills: { committee: { grillMe: true }, loop: { grillMe: true } } }, true),
    "a plan start has no opening Committee Arbiter to interview");
  check(!needsOpeningInterview({ workflowSkills: { loop: { grillMe: false } } }),
    "disabled Grill-me does not require an interview");
  check(workflowSkillsError({ workflowSkills: { committee: { iHaveAdhd: "yes" } } })?.reason === "loop_config_skills_invalid",
    "invalid ADHD preference is refused");
  check(workflowSkillsError({ workflowSkills: { committee: { ponytail: "old-value" } } }) === null,
    "a leftover Ponytail key in loop.json is ignored");
  check(workflowSkillsError({ workflowSkills: { orchestration: { grillMe: "old-value" } } }) === null,
    "legacy Orchestration Grill-me preference is ignored");
  const selectedSkills = stageSkills({ workflowSkills: {
    committee: { grillMe: false },
    orchestration: { grillMe: false },
    loop: { iHaveAdhd: true, grillMe: false },
  } }, "committee");
  check(selectedSkills.iHaveAdhd === true, "Loop ADHD switch reaches the Arbiter");
  const arbiterSkillsPrompt = arbiterPrompt({ dir: "D", n: 1, problemFile: "P", repo: "R", optionalSkills: selectedSkills });
  check(!/ponytail/i.test(arbiterSkillsPrompt), "the Arbiter prompt does not mention Ponytail");
  check(arbiterSkillsPrompt.includes("Read and follow the installed i-have-adhd/SKILL.md"),
    "ADHD guidance reaches only the Arbiter prompt");
  const orchestrationSkills = stageSkills({ workflowSkills: {
    orchestration: { ponytail: true, iHaveAdhd: true, grillMe: true },
  } }, "orchestration");
  check(!("grillMe" in orchestrationSkills), "Orchestration stage skills never include Grill-me");
  check(!("ponytail" in orchestrationSkills), "a leftover Ponytail switch does not reach Orchestration");
  const orchestratorSkillsPrompt = orchestratorPrompt({
    dir: "D", runNo: 1, repo: "R", verdictFile: "V", optionalSkills: orchestrationSkills,
  });
  check(!/ponytail/i.test(orchestratorSkillsPrompt), "the Orchestrator prompt does not mention Ponytail");
  check(orchestratorSkillsPrompt.includes("fresh --independent cross-review session") &&
    !orchestratorSkillsPrompt.includes("cross-review from another provider"),
    "Loop Orchestrator receives the fresh-session review rule without a provider-family gate");
  check(orchestratorSkillsPrompt.includes("Read and follow the installed i-have-adhd/SKILL.md"),
    "ADHD guidance reaches only the Orchestrator prompt");

  // Fixed, realistic, machine-independent paths in the layout the driver actually creates:
  // judgements under <Documents>\Committee\<project> and runs under <Documents>\Orchestration\<project>.
  const DOCS = String.raw`C:\Users\Someone\Documents`;
  const PROBLEM = String.raw`C:\Users\Someone\.committee\problems\chain-ux-fixes-2026-08-25.md`;
  const REPO_PATH = String.raw`C:\Users\Someone\Documents\Arbiter`;
  const PROJECT = "generated-project";
  const judgementDir = (project) => `${DOCS}\\Committee\\${project}\\judgement-003`;
  const runDir = (project) => `${DOCS}\\Orchestration\\${project}\\run-014`;

  // The per-question cap is READ from the driver, never chosen here. It used to bound a command
  // line; it now bounds the file the driver writes and the line it appends to the chain log. It is
  // still read rather than assumed, because a cap that quietly stops capping is the same defect
  // wherever the text lands: changing the slice to 800 once left every runner check green while
  // the real cost per round doubled.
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

  const ASKED_FILE = `${runDir(PROJECT)}\\asked-questions.md`;
  const orchestratorWith = (n, project = PROJECT) =>
    orchestratorPrompt({
      dir: runDir(project),
      runNo: 14,
      repo: REPO_PATH,
      verdictFile: `${DOCS}\\Committee\\${project}\\judgement-003\\j003-verdict.md`,
      askedFile: n > 0 ? `${runDir(project)}\\asked-questions.md` : null,
      askedCount: n,
    });
  const arbiterWith = (seeded, project = PROJECT) =>
    arbiterPrompt({
      dir: judgementDir(project),
      n: 3,
      problemFile: PROBLEM,
      repo: REPO_PATH,
      seed: seeded ? `${runDir(project)}\\escalation-001.md` : null,
    });

  // The plan-chain shapes, built exactly as the driver builds them: the escalation in the problem
  // position, the FROZEN copy in the run directory as standing context, and — for a later
  // committee — the prior-judgement sentence.
  const PLAN_COPY = `${runDir(PROJECT)}\\source-plan.md`;
  const orchestratorPlanWith = (opts) =>
    orchestratorPrompt({ dir: runDir(PROJECT), runNo: 14, repo: REPO_PATH, ...opts });
  const arbiterPlanWith = (priorJudgements = [], optionalSkills = {}) =>
    arbiterPrompt({
      dir: judgementDir(PROJECT),
      n: 3,
      problemFile: `${runDir(PROJECT)}\\escalation-001.md`,
      repo: REPO_PATH,
      seed: `${runDir(PROJECT)}\\escalation-001.md`,
      planCopy: PLAN_COPY,
      priorJudgements,
      optionalSkills,
    });

  // One budget per stage shape, each roughly 100-200 characters above its measured prompt — tight
  // enough that any material sentence added to either prompt fails here, where it is cheap, rather
  // than bloating a live dispatch unnoticed. The orchestrator has four: its brake-carrying launch
  // is a fixed shape — a path and a count — with a worst case of its own, and budgeting only the
  // base would budget the easy path; the two plan-carrying shapes got budgets of their own rather
  // than a raise of the two that existed, because raising ORCHESTRATOR_BRAKE_BUDGET to cover the
  // verdict+plan+brake worst case (measured 1616) would hand the plain braked launch (measured
  // 1423) three hundred characters of unnoticed room, and the plan-start shape (measured 1177) sat
  // 23 under the base budget — no room for even a wording fix before a false failure.
  // Raised by ~350 on 2026-09-03 for the two operator rules the prompt now carries — no repository
  // survey by the orchestrator, and two reviews on every attempt — measured at 1352 / 1753 / 1507 /
  // 1946 the day they were added. The headroom above each is the same 100-200 as before.
  const ORCHESTRATOR_PROMPT_BUDGET = 1500;
  const ORCHESTRATOR_BRAKE_BUDGET = 1900;
  const ORCHESTRATOR_PLAN_BUDGET = 1650;
  const ORCHESTRATOR_PLAN_BRAKE_BUDGET = 2100;
  const ORCHESTRATOR_SKILLS_BRAKE_BUDGET = 2300;
  // The arbiter keeps one budget: the plan-chain later-committee shape is now the stage's worst
  // case (measured 1578, against 1505 for the ordinary seeded shape) and it still lands inside the
  // existing 1700 with the calibrated margin, so a new constant would only relabel the same number.
  const ARBITER_PROMPT_BUDGET = 1700;
  const ARBITER_ADHD_BUDGET = 1850;
  const orchestratorBase = orchestratorWith(0).length;
  const orchestratorBraked = orchestratorWith(1).length;
  // Seeded is the arbiter's real worst case: every chain that reopens after an escalation launches
  // its arbiter with the seed sentence, so budgeting the unseeded one would budget the easy path.
  const arbiterBase = arbiterWith(true).length;
  check(
    orchestratorBase <= ORCHESTRATOR_PROMPT_BUDGET,
    `base orchestrator prompt fits its own budget (${orchestratorBase}/${ORCHESTRATOR_PROMPT_BUDGET})`,
  );
  check(
    orchestratorBraked <= ORCHESTRATOR_BRAKE_BUDGET,
    `orchestrator prompt carrying the brake fits its own budget (${orchestratorBraked}/${ORCHESTRATOR_BRAKE_BUDGET})`,
  );
  check(
    arbiterBase <= ARBITER_PROMPT_BUDGET,
    `seeded arbiter prompt fits its own budget (${arbiterBase}/${ARBITER_PROMPT_BUDGET})`,
  );
  const seedCost = arbiterBase - arbiterWith(false).length;
  check(
    seedCost > 0 && seedCost < QUESTION_MAX,
    `the escalation seed costs the arbiter one sentence and a path (${seedCost})`,
  );

  // The plan-chain shapes against their budgets. The later committee carries the prior-judgement
  // sentence, which the first does not, so the first alone would budget the easy path.
  const arbiterPlanFirst = arbiterPlanWith([]).length;
  const arbiterPlanLater = arbiterPlanWith(["judgement-001", "judgement-002"]).length;
  const orchestratorPlanStart = orchestratorPlanWith({ verdictFile: null, planCopy: PLAN_COPY }).length;
  const orchestratorPlanBraked = orchestratorPlanWith({
    verdictFile: `${DOCS}\\Committee\\${PROJECT}\\judgement-003\\j003-verdict.md`,
    planCopy: PLAN_COPY,
    askedFile: ASKED_FILE,
    askedCount: 8,
  }).length;
  const arbiterAdhd = arbiterPlanWith(["judgement-001", "judgement-002"], { iHaveAdhd: true }).length;
  const orchestratorSkillsBraked = orchestratorPlanWith({
    verdictFile: `${DOCS}\\Committee\\${PROJECT}\\judgement-003\\j003-verdict.md`,
    planCopy: PLAN_COPY,
    askedFile: ASKED_FILE,
    askedCount: 8,
    optionalSkills: { iHaveAdhd: true },
  }).length;
  check(
    arbiterPlanFirst <= ARBITER_PROMPT_BUDGET,
    `a plan chain's first-committee arbiter prompt fits the arbiter budget (${arbiterPlanFirst}/${ARBITER_PROMPT_BUDGET})`,
  );
  check(
    arbiterPlanLater <= ARBITER_PROMPT_BUDGET,
    `a plan chain's later-committee arbiter prompt fits it too (${arbiterPlanLater}/${ARBITER_PROMPT_BUDGET})`,
  );
  check(
    arbiterAdhd <= ARBITER_ADHD_BUDGET,
    `an ADHD-enabled arbiter prompt fits its budget (${arbiterAdhd}/${ARBITER_ADHD_BUDGET})`,
  );
  check(
    orchestratorSkillsBraked <= ORCHESTRATOR_SKILLS_BRAKE_BUDGET,
    `an ADHD orchestration prompt fits its budget (${orchestratorSkillsBraked}/${ORCHESTRATOR_SKILLS_BRAKE_BUDGET})`,
  );
  check(
    orchestratorPlanStart <= ORCHESTRATOR_PLAN_BUDGET,
    `a plan-start orchestrator prompt fits its own budget (${orchestratorPlanStart}/${ORCHESTRATOR_PLAN_BUDGET})`,
  );
  check(
    orchestratorPlanBraked <= ORCHESTRATOR_PLAN_BRAKE_BUDGET,
    `a braked plan-chain orchestrator prompt carrying a verdict fits its own budget (${orchestratorPlanBraked}/${ORCHESTRATOR_PLAN_BRAKE_BUDGET})`,
  );
  // The prior-judgement sentence names the LATEST earlier judgement, never all of them, so a chain
  // that opens more committees does not grow the launch that opens them — the same fixed-cost
  // property the brake list has.
  const manyPrior = arbiterPlanWith(["judgement-001", "judgement-002", "judgement-003", "judgement-004", "judgement-005"]).length;
  check(
    Math.abs(manyPrior - arbiterPlanWith(["judgement-005"]).length) <= 2,
    `the prior-judgement sentence costs the same at 1 judgement and at 5 (${arbiterPlanWith(["judgement-005"]).length} then ${manyPrior})`,
  );

  // The truth each committee of a plan chain is told, at the prompt level. "No committee has judged
  // this chain" is true of the first and of no other; the old branch said it to every one of them,
  // and never told a later committee what the earlier ones had decided.
  const firstCommittee = arbiterPlanWith([]);
  const laterCommittee = arbiterPlanWith(["judgement-001"]);
  check(firstCommittee.includes("No committee has judged this chain"), "the first committee of a plan chain is told it is the first");
  check(!laterCommittee.includes("No committee has judged this chain"), "a later one is not told the chain is unjudged");
  check(laterCommittee.includes("judgement-001"), "and is told where the latest earlier judgement is");
  for (const prompt of [firstCommittee, laterCommittee]) {
    check(/Judge the question in the file above, not the plan\./.test(prompt), "both forms still judge the escalation rather than the plan");
    check(prompt.includes(PLAN_COPY), "and both name the frozen plan copy as standing context");
  }

  // The two inputs are a branch, never one shared sentence. Folded together as `verdictFile ??
  // planCopy` they would read correctly here and still send a run that has no verdict off to copy
  // one — or, with the key simply absent, interpolate the literal text "undefined" and fail the
  // stage at launch. The sanity gate below catches the second; this catches the first.
  const planStartPrompt = orchestratorPlanWith({ verdictFile: null, planCopy: PLAN_COPY });
  check(!planStartPrompt.includes("The verdict to implement is at"), "a plan start is never sent after a verdict that does not exist");
  check(planStartPrompt.includes(PLAN_COPY), "a plan start is sent after the plan copy instead");

  // The property that made the old ceiling reachable is gone, and this is where that is recorded
  // as a measurement rather than as a claim: each further asked question used to add a whole
  // capped question to the launch; it now adds nothing. Two questions and fifty produce the same
  // prompt but for the digits of the count.
  const brakeOne = orchestratorWith(1).length;
  const brakeMany = orchestratorWith(50).length;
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

  // A question written the way agents write, driven through the REAL driver function that reads
  // it. What used to be asserted next — that the braked launch vector passed the shell guard — is
  // vacuous now that no launch vector exists; the bridge section below asserts the stronger
  // property with the real launcher instead: this text can ride a launch payload byte for byte.
  const HOSTILE =
    "The cache hit rate sits near 40% after the change and `i % 2` still picks the shard; " +
    "should %TEMP% be honoured when the finder returns undefined for a missing brief, " +
    "or is NaN the better sentinel there?";
  writeFileSync(path.join(capDir, "escalation-002.md"), `# Escalation\n\n## Question\n\n${HOSTILE}\n`);
  const hostileQuestion = escalationQuestion(capDir);
  eq(hostileQuestion, HOSTILE, "the driver hands the escalated question on byte for byte");

  const braked = orchestratorWith(1);
  check(braked.includes(ASKED_FILE), "the braked prompt names the list's absolute path");
  check(!braked.includes("cache hit rate"), "and carries none of the question it stands for");

  // assertPromptSane applies to the WHOLE prompt, so every shape the driver can build is driven
  // through it — including the two that interpolate an absent value. `askedFile: null` with a
  // count of 0 must not leave a literal "null" or "undefined" anywhere, and the same for a
  // seedless arbiter.
  const sane = [
    ["orchestrator, no brake", orchestratorWith(0), runDir(PROJECT)],
    ["orchestrator, brake", braked, runDir(PROJECT)],
    ["orchestrator, brake with a large count", orchestratorWith(50), runDir(PROJECT)],
    ["arbiter, unseeded", arbiterWith(false), judgementDir(PROJECT)],
    ["arbiter, seeded", arbiterWith(true), judgementDir(PROJECT)],
    ["arbiter, plan chain's first committee", firstCommittee, judgementDir(PROJECT)],
    ["arbiter, plan chain's later committee", laterCommittee, judgementDir(PROJECT)],
    ["orchestrator, plan start", planStartPrompt, runDir(PROJECT)],
    [
      "orchestrator, plan chain after its committee",
      orchestratorPlanWith({
        verdictFile: `${DOCS}\\Committee\\${PROJECT}\\judgement-003\\j003-verdict.md`,
        planCopy: PLAN_COPY,
        askedFile: ASKED_FILE,
        askedCount: 8,
      }),
      runDir(PROJECT),
    ],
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

// ---------------------------------------------------------------- loop: what a run is given before it starts

// The two documents the driver writes into a run directory, and the question of whether the
// caller's plan file still says what the chain was started with. The failure modes are the old
// branch's: a plan copy re-read from the caller's path at every iteration shipped unrecorded work
// when the file was edited mid-chain, and a plan moved or locked between two runs threw ENOENT
// straight out of the chain — no chain-end line, no links, no outcome record, and a run number
// already spent on an empty directory.
section("loop — the plan copy and the brake list a run is given");
{
  const s = src("arbiter-loop/loop-run.mjs");
  const body = [lift(s, "sha256File"), lift(s, "planFileDrift"), lift(s, "writeRunInputs"),
    "return { planFileDrift, writeRunInputs };"].join("\n");
  const { planFileDrift, writeRunInputs } = new Function("createHash", "readFileSync", "writeFileSync", "path", body)(
    (await import("node:crypto")).createHash,
    readFileSync,
    writeFileSync,
    path,
  );

  const dir = path.join(os.tmpdir(), "runner-test-run-inputs");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });

  const planBytes = Buffer.from("# Plan\n\nSplit the scheduler.\n");
  const ok = writeRunInputs(dir, { planBytes, asked: ["Where should the budget live?"] });
  check(ok.ok, "writing a run's inputs succeeds", JSON.stringify(ok));
  check(readFileSync(path.join(dir, "source-plan.md")).equals(planBytes), "the plan copy is the bytes it was handed, byte for byte");
  const askedText = readFileSync(path.join(dir, "asked-questions.md"), "utf8");
  check(/1\. Where should the budget live\?/.test(askedText), "the brake list is numbered");
  check(/decisions\.md as a repeat/.test(askedText), "and carries the same standing instructions the inline writer carried");
  eq(writeRunInputs(dir, { planBytes: null, asked: [] }).planCopy, null, "a chain with no plan writes no plan copy");
  eq(writeRunInputs(dir, { planBytes, asked: [] }).askedFile, null, "and a chain with nothing asked yet writes no brake list");

  // The failure that has to reach `finish()` rather than the stack: a run directory that cannot be
  // written into. Every other failure in this driver is a returned reason, and this one was not.
  const gone = writeRunInputs(path.join(dir, "no-such-run-directory"), { planBytes, asked: [] });
  check(gone.ok === false && gone.reason === "run_inputs_unwritable", "an unwritable run directory is a returned reason, not a throw", JSON.stringify(gone));
  check(String(gone.detail).includes("source-plan.md"), "and the reason names the file it could not write", String(gone.detail));

  // Drift never throws and never decides: it only answers whether the caller's file still holds
  // what the chain was hashed from.
  const planFile = path.join(dir, "plan.md");
  writeFileSync(planFile, planBytes);
  const plan = { file: planFile, sha256: (await import("node:crypto")).createHash("sha256").update(planBytes).digest("hex") };
  eq(planFileDrift(plan), null, "an untouched plan file has not drifted");
  writeFileSync(planFile, "# Plan\n\nActually, do not.\n");
  check(/^has changed since the chain started/.test(planFileDrift(plan)), "an edited one says so", String(planFileDrift(plan)));
  rmSync(planFile, { force: true });
  eq(planFileDrift(plan), "is no longer readable", "and one that is gone is reported rather than thrown");
  rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- the bridge carries every launch

// This section used to encode the fast/non-fast split: fast seats and stages through the bridge,
// everything else through `paseo run` behind the CLI shell guard. The split is gone — the CLI
// launch path was the root cause of a long line of failures (a dispatch refused at 2056 chars,
// escalations refused over a '%', quote-truncated messages) — so both halves are asserted for
// EVERY runner: a launch goes through the bridge (the bridge counter moves), and never through
// `paseo run` (the CLI counter stays put). The CLI counters are kept injectable on purpose: a
// silent CLI fallback reintroduced on bridge failure would move them, and that regression is the
// symmetric twin of the one the old counters caught.
section("every launch rides the bridge: config boundaries, payload threading, and no CLI fallback");
{
  const committee = src("committee/spawn-round.mjs");
  const orchestration = src("orchestration/run-role.mjs");
  const loop = src("arbiter-loop/loop-run.mjs");
  const badValues = [null, 0, 1, "false", {}, []];
  const { EventEmitter } = await import("node:events");
  const FAST_LAUNCH = await import(pathToFileURL(path.join(TEST_ROOTS.committeeHome, "lib", "paseo-fast-launch.mjs")).href);

  for (const value of [undefined, false, true, ...badValues]) {
    const valid = TRANSPORT.assertFastMode(value, "probe.fast").ok;
    eq(valid, value === undefined || typeof value === "boolean", `shared fast validator handles ${JSON.stringify(value)}`);
  }

  check(committee.includes("fast: s.fast === true"), "seat pins freeze fast with a strict true check");
  check(committee.includes("assertFastMode(pin.seats?.[seat]?.fast"), "loaded seat pins validate fast before use");
  check(committee.includes('fail("pin_fast_invalid"'), "corrupt seat pins have a named refusal");
  check(committee.includes("{ timeoutMs: LAUNCH_TIMEOUT_MS }"), "committee passes its launch timeout to the bridge");
  check(/bits\.push\(`fast \$\{s\.fast === true/.test(committee), "seat disclosure appends strict fast on/off state");
  check(!/\bfast\b/.test(lift(committee, "seatLabels")), "fast is not added to committee labels");
  check(!/\bfast\b/.test(lift(committee, "memberPrompt")), "fast is not added to member prompts");
  check(orchestration.includes("configuredRoleProfile(cfg, o.role, o.independent)"), "role launches use the configured profile selection");

  // The split is gone in both directions. The shape this suite used to DEMAND of all three
  // runners — `if (fast !== true) { const safe = assertShellSafe(resolvePaseo(), args); … }` — is
  // now the shape it FORBIDS, so the ceiling cannot silently reacquire a launch dependency; and
  // each runner must hand the bridge the configured flag at its one launch site.
  const SHELL_GUARD_SHAPE =
    /if \((?:cfg\.)?fast !== true\) \{\s*(?:\/\/[^\n]*\n\s*)*const safe = assertShellSafe\(resolvePaseo\(\), args\);/;
  check(!SHELL_GUARD_SHAPE.test(committee), "the seat runner no longer stands the CLI shell guard in front of a launch");
  check(!SHELL_GUARD_SHAPE.test(orchestration), "the role runner no longer stands the CLI shell guard in front of a launch");
  check(!SHELL_GUARD_SHAPE.test(loop), "the loop driver no longer stands the CLI shell guard in front of a launch");
  for (const [name, source] of [["seat runner", committee], ["role runner", orchestration], ["loop driver", loop]]) {
    check(!/fast !== true/.test(source), `the ${name} no longer branches any launch on fast !== true`);
    check(!/runPaseo\(\s*\[\s*"run"/.test(source), `the ${name} never sends paseo run to the CLI`);
    check(!/"run",\s*"--provider"|"run",\s*"-d"/.test(source), `the ${name} builds no run argument vector`);
    check(source.includes("launchFastAgent("), `the ${name} launches through the bridge`);
    check(
      source.includes("fast: cfg.fast === true") || source.includes("fast: fast === true"),
      `the ${name} threads the configured fast flag into the payload`,
    );
  }
  check(!/assertShellSafe|winQuote/.test(committee), "the seat runner no longer touches the CLI argument guard at all");
  check(!/assertShellSafe|winQuote/.test(loop), "the loop driver no longer touches the CLI argument guard at all");
  // The role runner keeps the guard exactly where a vector still crosses cmd.exe: agent inspect
  // and workspace archive. Those two call sites, and only those.
  eq(orchestration.split("assertShellSafe(").length - 1, 2, "the role runner's shell guard survives at exactly two CLI sites");
  check(/const safe = assertShellSafe\(cli, args\);/.test(lift(orchestration, "inspectLiveness")), "one is inspect");
  check(/assertShellSafe\(resolvePaseo\(\), archiveArgs\)/.test(orchestration), "the other is workspace archive");
  check(/if \(fast === true && \(!provider \|\| !model\)\)/.test(orchestration), "the role runner's provider/model guard stays gated on fast");

  // ---- the role runner's launch, driven through its seam. A mutation audit proved the regexes
  // above are spelling-sensitive: an evasively-written `paseo run` fallback in modeRun passed every
  // suite while the seat and loop runners' counter-driven tests caught the same mutation. The seam
  // takes its dependencies under the MODULE names, so a fallback typed naturally inside it calls
  // the counted double — and modeRun itself is pinned to zero direct calls of either function, so
  // the fallback cannot simply move outside the seam.
  {
    const modeRunBody = lift(orchestration, "modeRun");
    eq(modeRunBody.split("runPaseo(").length - 1, 0, "modeRun never touches runPaseo directly");
    eq(modeRunBody.split("launchFastAgent(").length - 1, 0, "modeRun launches only through the seam");
    check(modeRunBody.includes("performRoleLaunch("), "  which is performRoleLaunch");

    const performRoleLaunch = new Function(`${lift(orchestration, "performRoleLaunch")}; return performRoleLaunch;`)();
    const idOf = (a) => (a && a.id) || null;
    let roleBridgeCalls = 0;
    let roleCliCalls = 0;
    const countingCli = async () => {
      roleCliCalls += 1;
      return { code: 0, out: "{}", err: "" };
    };

    const okLaunch = await performRoleLaunch({ fast: false, provider: "codex", labels: ["run=r1"] }, 60000, {
      launchFastAgent: async () => { roleBridgeCalls += 1; return { agentId: "ag-role-1" }; },
      findAgentByLabels: async () => { throw new Error("not consulted on success"); },
      runPaseo: countingCli,
      agentIdOf: idOf,
    });
    eq(okLaunch.agentId, "ag-role-1", "a role launch takes its agent id from the bridge result");
    eq(roleBridgeCalls, 1, "  the bridge counter moves");
    eq(roleCliCalls, 0, "  and the role launch never reaches paseo run");

    const refusal = Object.assign(new Error("daemon said no, at length"), { reason: "fast_creation_rejected" });
    const failed = await performRoleLaunch({ fast: false, provider: "codex", labels: ["run=r1"] }, 60000, {
      launchFastAgent: async () => { roleBridgeCalls += 1; throw refusal; },
      findAgentByLabels: async () => { throw new Error("a rejection is pre-creation; nothing to recover"); },
      runPaseo: countingCli,
      agentIdOf: idOf,
    });
    eq(failed.agentId, null, "a bridge refusal leaves the role without an agent");
    eq(failed.bridgeError?.reason, "fast_creation_rejected", "  under the bridge's own reason");
    eq(roleCliCalls, 0, "  and the role launch never falls back to paseo run");

    const timeout = Object.assign(new Error("bridge bound expired"), { reason: "fast_bridge_timeout" });
    const recovered = await performRoleLaunch({ fast: false, provider: "codex", labels: ["run=r9"] }, 1, {
      launchFastAgent: async () => { throw timeout; },
      findAgentByLabels: async (labels) => {
        eq(labels?.[0], "run=r9", "  the timeout recovery searches by the dispatch's own labels");
        return { status: "found", agent: { id: "ag-recovered" } };
      },
      runPaseo: countingCli,
      agentIdOf: idOf,
    });
    eq(recovered.launchTimedOut, true, "a bridge timeout is a timeout, not a refusal");
    eq(recovered.agentId, "ag-recovered", "  and the live agent is recovered by labels");
    eq(roleCliCalls, 0, "  without the CLI launching anything");
  }

  // ---- the seat runner, driven. Both halves per case: the bridge counter moves, the CLI counter
  // does not — and a bridge failure is a named failure with no CLI fallback.
  let bridgeSeatCalls = 0;
  let cliSeatCalls = 0;
  let seatShellGuards = 0;
  let seatReservationsReleased = 0;
  let seatBrakeChecks = 0;
  let seatReapCalls = 0;
  const seatLaunches = [];
  const makeSpawnSeat = (overrides = {}) => new Function(
    "memberSkillInstalled",
    "releaseReservation",
    "seatLabels",
    "memberPrompt",
    "assertShellSafe",
    "resolvePaseo",
    "staggerSameProvider",
    "awaitMemoryHeadroom",
    "reapCompletedRounds",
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
    () => { seatShellGuards++; return { ok: true }; },
    () => "paseo",
    async () => {},
    overrides.awaitMemoryHeadroom ?? (async () => { seatBrakeChecks++; return { ok: true }; }),
    async () => { seatReapCalls++; return undefined; },
    () => 60000,
    async () => {},
    async () => {
      cliSeatCalls++;
      return { code: 0, out: JSON.stringify({ agentId: "cli-agent" }), err: "" };
    },
    TRANSPORT.lastJsonObject,
    overrides.launchFastAgent ?? (async (options, dependencies) => {
      bridgeSeatCalls++;
      seatLaunches.push({ options, dependencies });
      return { agentId: "bridge-agent", status: "running", provider: options.provider, cwd: options.cwd, title: options.title };
    }),
    () => false,
    async () => { throw new Error("a successful launch must not recover by labels"); },
    (value) => value && value.agentId,
    () => {},
    () => "submitted",
    async () => { throw new Error("submitted evidence must not wait"); },
    60000,
  );
  const spawnSeat = makeSpawnSeat();
  const seatArgs = (pin) => ({
    dir: "D:\\judgement-001",
    judgement: 1,
    round: 1,
    seat: "c1",
    pin,
    workspace: "wks-seat",
    timeout: "1m",
    nonce: "nonce",
    labels: ["seat=c1"],
  });

  const fastSeatResult = await spawnSeat(seatArgs({
    seats: { c1: { provider: "codex", model: "gpt-fast", thinking: "high", mode: "full-access", fast: true } },
    agents: {},
    reservations: {},
  }));
  eq(fastSeatResult.status, "submitted", "a fast seat keeps the existing completion result shape");
  eq(bridgeSeatCalls, 1, "a fast seat calls the bridge once");
  eq(cliSeatCalls, 0, "and never paseo run");
  const fastSeatLaunch = seatLaunches[seatLaunches.length - 1];
  check(
    fastSeatLaunch && fastSeatLaunch.options.fast === true && fastSeatLaunch.options.workspace === "wks-seat",
    "the fast seat payload carries fast and its existing workspace",
  );
  check(
    fastSeatLaunch && fastSeatLaunch.options.initialPrompt === "member prompt" && fastSeatLaunch.options.labels[0] === "seat=c1",
    "the fast seat payload carries the existing prompt and labels",
  );
  eq(fastSeatLaunch && fastSeatLaunch.dependencies.timeoutMs, 60000, "the fast seat passes its launch timeout dependency");

  const ordinarySeatResult = await spawnSeat(seatArgs({
    seats: { c1: { provider: "codex", fast: false } },
    agents: {},
    reservations: {},
  }));
  eq(ordinarySeatResult.status, "submitted", "a fast-off seat keeps the same completion result shape");
  eq(bridgeSeatCalls, 2, "a fast-off seat launches through the bridge");
  eq(cliSeatCalls, 0, "a fast-off seat never touches paseo run");
  eq(seatShellGuards, 0, "no seat launch consults the CLI shell guard");
  const offSeatLaunch = seatLaunches[seatLaunches.length - 1];
  check(offSeatLaunch && offSeatLaunch.options.fast === false, "the fast-off seat payload records fast as explicitly off");
  check(offSeatLaunch && !("model" in offSeatLaunch.options), "a modelless fast-off seat omits the model key for the daemon default");

  // NO FALLBACK: a bridge failure is a named seat failure, the reservation is released, and the
  // CLI is never consulted. A silent `paseo run` retry here would reintroduce every command-line
  // constraint unpredictably, which is exactly what this conversion removed.
  const seatReleasesBefore = seatReservationsReleased;
  const refusedSpawnSeat = makeSpawnSeat({
    launchFastAgent: async () => {
      bridgeSeatCalls++;
      const error = new Error("Fast mode launches are rejected: the account has no usage credits");
      error.reason = "fast_creation_rejected";
      throw error;
    },
  });
  const refusedSeatResult = await refusedSpawnSeat(seatArgs({
    seats: { c1: { provider: "codex", model: "gpt", fast: false } },
    agents: {},
    reservations: {},
  }));
  eq(refusedSeatResult.status, "fast_creation_rejected", "a bridge refusal fails the seat under the bridge's own reason");
  check(String(refusedSeatResult.detail || "").includes("no usage credits"), "  carrying the daemon's own words", refusedSeatResult.detail);
  eq(cliSeatCalls, 0, "  and the seat never falls back to paseo run");
  eq(seatReservationsReleased - seatReleasesBefore, 1, "  and the reservation it took is released");

  // The fast-only provider/model guard stays fast-only: a fast seat without a model is refused
  // before the bridge, a fast-off seat without a model launches.
  const bridgeCallsBefore = bridgeSeatCalls;
  const modellessFast = await spawnSeat(seatArgs({
    seats: { c1: { provider: "codex", fast: true } },
    agents: {},
    reservations: {},
  }));
  eq(modellessFast.status, "fast_mode_capability_unanswerable", "a fast seat without a model is refused before the bridge");
  eq(bridgeSeatCalls, bridgeCallsBefore, "  and the bridge is never called for it");

  // ---- the memory brake, plumbed. Every seat launch consults it, and a refusal is a named
  // pre-launch failure that releases the reservation and never reaches the bridge — no process is
  // started, so the machinery must not read it as a reason to retry.
  check(seatBrakeChecks > 0, "every seat launch asks the memory brake for room first");
  const brakedBridgeBefore = bridgeSeatCalls;
  const brakedReleasesBefore = seatReservationsReleased;
  const brakedSeat = makeSpawnSeat({
    awaitMemoryHeadroom: async () => ({
      ok: false,
      reason: "memory_low",
      waitable: true,
      detail: "819 MB usable (819 free less 0 in flight) is under the 3840 MB a claude launch needs",
    }),
  });
  const brakedResult = await brakedSeat(seatArgs({
    seats: { c1: { provider: "claude", model: "sonnet", fast: false } },
    agents: {},
    reservations: {},
  }));
  eq(brakedResult.status, "memory_low", "a seat refused for memory fails by the brake's own name");
  check(String(brakedResult.detail || "").includes("819 MB usable"), "  carrying the arithmetic the operator will ask for", brakedResult.detail);
  eq(bridgeSeatCalls, brakedBridgeBefore, "  and no member is created");
  eq(seatReservationsReleased - brakedReleasesBefore, 1, "  and the reservation it took is released");

  // ---- the loop driver, driven the same way, plus the anti-drift comparison. The options the
  // driver hands the bridge are compared against the SHIPPED builder for the same stage: a second
  // copy of the payload built inside runDriver, or a key added after the call, shows up here as an
  // inequality. The replica this replaces was not hypothetical — a `--tag` flag added to the old
  // CLI vector left all 329 runner checks green while the real launch overran its budget.
  let bridgeDriverCalls = 0;
  let cliDriverCalls = 0;
  let driverBrakeChecks = 0;
  const driverLaunches = [];
  const loopLaunchOptions = new Function(`${lift(loop, "driverLaunchOptions")}; return driverLaunchOptions;`)();
  const makeRunDriver = (overrides = {}) =>
    new Function(
      "assertPromptSane",
      "assertShellSafe",
      "resolvePaseo",
      "driverLaunchOptions",
      "staggerSameProvider",
      "awaitMemoryHeadroom",
      "parseDuration",
      "runPaseo",
      "lastJsonObject",
      "launchFastAgent",
      "findAgentByLabels",
      "makeProgressWatcher",
      "readAgentState",
      "inspectAgent",
      "sleep",
      "IDLE_GRACE_MS",
      "PERMISSION_GRACE_MS",
      "Date",
      `${lift(loop, "runDriver")}; return runDriver;`,
    )(
      overrides.assertPromptSane ?? (() => ({ ok: true })),
      () => ({ ok: true }),
      () => "paseo",
      loopLaunchOptions,
      async () => {},
      overrides.awaitMemoryHeadroom ?? (async () => { driverBrakeChecks++; return { ok: true }; }),
      () => 60000,
      async () => {
        cliDriverCalls++;
        return { code: 0, out: JSON.stringify({ agentId: "cli-driver-agent" }), err: "" };
      },
      TRANSPORT.lastJsonObject,
      overrides.launchFastAgent ?? (async (options, dependencies) => {
        bridgeDriverCalls++;
        driverLaunches.push({ options, dependencies });
        return { agentId: "bridge-driver-agent", status: "running", provider: options.provider, cwd: options.cwd, title: options.title };
      }),
      async () => { throw new Error("a successful launch must not recover by labels"); },
      overrides.makeProgressWatcher ?? (() => ({ sinceChange: () => 0 })),
      () => { throw new Error("completion should see isDone first"); },
      async () => { throw new Error("completion should see isDone first"); },
      async () => { throw new Error("completion should see isDone first"); },
      30000,
      15000,
      overrides.Date ?? Date,
    );
  const runDriver = makeRunDriver();
  const stageArgs = (cfg, prompt = "driver prompt") => ({
    kind: "arbiter",
    prompt,
    cwd: "D:\\stage",
    labels: ["stage=arbiter"],
    title: "Loop Arbiter",
    timeout: "1m",
    cfg,
    isDone: () => true,
  });

  const fastDriverResult = await runDriver(stageArgs({ provider: "codex", model: "gpt-fast", mode: "full-access", thinking: "high", fast: true }));
  check(fastDriverResult.ok && fastDriverResult.agentId === "bridge-driver-agent", "a fast loop stage keeps the driver result shape");
  eq(bridgeDriverCalls, 1, "a fast loop stage calls the bridge once");
  eq(cliDriverCalls, 0, "and never paseo run");
  const fastDriverLaunch = driverLaunches[driverLaunches.length - 1];
  check(fastDriverLaunch && fastDriverLaunch.options.fast === true, "the fast stage payload carries fast");
  eq(fastDriverLaunch && fastDriverLaunch.dependencies.timeoutMs, 60000, "the fast stage passes its launch timeout dependency");

  const offCfg = { provider: "codex", model: "gpt", mode: "full-access", thinking: "high", fast: false };
  const ordinaryDriverResult = await runDriver(stageArgs(offCfg));
  check(
    ordinaryDriverResult.ok && ordinaryDriverResult.agentId === "bridge-driver-agent",
    "a fast-off loop stage keeps the driver result shape",
  );
  eq(bridgeDriverCalls, 2, "a fast-off loop stage launches through the bridge");
  eq(cliDriverCalls, 0, "a fast-off loop stage never touches paseo run");
  const offDriverLaunch = driverLaunches[driverLaunches.length - 1];
  check(offDriverLaunch && offDriverLaunch.options.fast === false, "the fast-off stage payload records fast as explicitly off");

  let clockMs = 0;
  const delayedDriver = makeRunDriver({
    Date: { now: () => clockMs },
    launchFastAgent: async () => {
      clockMs = 91 * 60000;
      return { agentId: "long-driver-agent" };
    },
  });
  const longStage = { ...stageArgs(offCfg), kind: "orchestrator", timeout: null };
  check((await delayedDriver(longStage)).ok, "the Orchestrator survives beyond the former 90-minute default");
  clockMs = 0;
  eq((await delayedDriver({ ...longStage, timeout: "90m" })).reason, "timeout",
    "an explicitly requested 90-minute limit still stops the stage");

  // The same brake in front of the driver's own stages. An arbiter launched into 0.8 GB free is the
  // launch that took the machine down.
  check(driverBrakeChecks > 0, "every loop stage asks the memory brake for room first");
  const brakedDriverBefore = bridgeDriverCalls;
  const brakedDriver = await makeRunDriver({
    awaitMemoryHeadroom: async () => ({ ok: false, reason: "memory_low", waitable: true, detail: "819 MB usable" }),
  })(stageArgs(offCfg));
  eq(brakedDriver.ok, false, "a stage refused for memory does not launch");
  eq(brakedDriver.reason, "memory_low", "  and fails by the brake's own name");
  eq(bridgeDriverCalls, brakedDriverBefore, "  with no agent created");
  eq(
    JSON.stringify(offDriverLaunch && offDriverLaunch.options),
    JSON.stringify(loopLaunchOptions({
      cwd: "D:\\stage",
      labels: ["stage=arbiter"],
      title: "Loop Arbiter",
      prompt: "driver prompt",
      cfg: offCfg,
    })),
    "the options that reached the bridge are exactly what the shipped builder returns",
  );

  // The stage cfg fixture is checked against the driver's own fallback slot by key, so a new
  // configurable flag that reaches the payload fails here rather than growing the real launch
  // unmeasured — the same discipline the old CLI-vector fixture carried.
  const builderKeys = [...new Set([...lift(loop, "driverLaunchOptions").matchAll(/cfg\.(\w+)/g)].map((m) => m[1]))].sort().join(" ");
  const fallbackSlotKeys = (() => {
    const m = /arbiter:\s*\{([^}]*)\}/.exec(lift(loop, "loopConfig"));
    return m ? m[1].split(",").map((kv) => kv.split(":")[0].trim()).filter(Boolean).sort().join(" ") : "";
  })();
  eq(fallbackSlotKeys, builderKeys, "the fallback slot's keys are exactly what the payload builder consumes");

  // ---- sidebar placement. A stage launched into a repository workspace hands the bridge that
  // workspace and the repository as cwd, anchors its prompt check and its progress watcher on the
  // stage directory (which is no longer its cwd), and changes nothing else about the payload.
  const placedOptions = loopLaunchOptions({
    cwd: "D:\\repo",
    labels: ["stage=arbiter"],
    title: "Loop Arbiter",
    prompt: "driver prompt",
    cfg: offCfg,
    workspace: "wks-repo",
  });
  eq(placedOptions.workspace, "wks-repo", "the builder forwards an explicit workspace id");
  check(
    !Object.prototype.hasOwnProperty.call(
      loopLaunchOptions({ cwd: "D:\\repo", labels: [], title: "T", prompt: "p", cfg: offCfg }),
      "workspace",
    ),
    "and omits the key when no workspace was resolved",
  );
  const sanityRequired = [];
  let watchedDir = null;
  const placedRunDriver = makeRunDriver({
    assertPromptSane: (_prompt, required) => {
      sanityRequired.push(...required);
      return { ok: true };
    },
    makeProgressWatcher: (dir) => {
      watchedDir = dir;
      return { sinceChange: () => 0 };
    },
  });
  const placedResult = await placedRunDriver({
    ...stageArgs(offCfg),
    cwd: "D:\\repo",
    progressDir: "D:\\stage",
    workspace: "wks-repo",
  });
  check(placedResult.ok && placedResult.agentId === "bridge-driver-agent", "a placed stage launches through the bridge");
  const placedLaunch = driverLaunches[driverLaunches.length - 1];
  eq(placedLaunch && placedLaunch.options.workspace, "wks-repo", "the placed stage's payload carries the workspace id");
  eq(placedLaunch && placedLaunch.options.cwd, "D:\\repo", "and the repository as its cwd");
  eq(JSON.stringify(sanityRequired), JSON.stringify(["D:\\stage"]), "the prompt check is anchored on the stage directory, not the launch cwd");
  eq(watchedDir, "D:\\stage", "and so is the progress watcher");
  watchedDir = null;
  const unplacedRunDriver = makeRunDriver({
    makeProgressWatcher: (dir) => {
      watchedDir = dir;
      return { sinceChange: () => 0 };
    },
  });
  const unplacedResult = await unplacedRunDriver(stageArgs(offCfg));
  check(unplacedResult.ok, "an unplaced stage still launches");
  eq(watchedDir, "D:\\stage", "without a placement the stage directory is both the cwd and the watched directory");
  check(
    !Object.prototype.hasOwnProperty.call(driverLaunches[driverLaunches.length - 1].options, "workspace"),
    "and its payload carries no workspace key",
  );

  // NO FALLBACK, driver half: a bridge failure is a named stage failure and the CLI stays cold.
  const refusedRunDriver = makeRunDriver({
    launchFastAgent: async () => {
      bridgeDriverCalls++;
      const error = new Error("Could not spawn Paseo launch bridge");
      error.reason = "fast_bridge_unavailable";
      throw error;
    },
  });
  const refusedDriverResult = await refusedRunDriver(stageArgs(offCfg));
  eq(refusedDriverResult.ok, false, "a bridge failure fails the loop stage");
  eq(refusedDriverResult.reason, "fast_bridge_unavailable", "  under the bridge's own reason");
  check(String(refusedDriverResult.detail || "").includes("Could not spawn"), "  carrying the bridge's own detail");
  eq(cliDriverCalls, 0, "  and the stage never falls back to paseo run");

  // assertPromptSane is a KEPT decision: it still gates every driver-built prompt before the
  // bridge, because it guards against interpolation bugs in prompts this system writes — while
  // agent-authored free text reaches prompts only as a file path since the brake moved off the
  // command line. A literal `undefined` is refused before any launch; a '%' — fatal on the old
  // command line — launches and arrives byte for byte.
  const saneBridgeBefore = bridgeDriverCalls;
  const saneRunDriver = makeRunDriver({ assertPromptSane: TRANSPORT.assertPromptSane });
  const interpolated = await saneRunDriver(stageArgs(offCfg, "Work in D:\\stage where the finder returns undefined"));
  eq(interpolated.ok, false, "a driver prompt carrying a literal undefined is still refused");
  eq(interpolated.reason, "prompt_interpolation_broken", "  under the sanity gate's own reason");
  eq(bridgeDriverCalls, saneBridgeBefore, "  before the bridge is ever called");
  const percentPrompt = "Work in D:\\stage at 40% capacity; honour %TEMP% verbatim";
  const percentResult = await saneRunDriver(stageArgs(offCfg, percentPrompt));
  check(percentResult.ok === true, "a percent-bearing prompt launches — no command line stands in its way");
  eq(
    driverLaunches[driverLaunches.length - 1].options.initialPrompt,
    percentPrompt,
    "and the payload carries it byte for byte",
  );

  // The same property through the REAL launcher, not a stub of it: text that used to be fatal on a
  // command line rides the payload file untouched and the launch proceeds.
  const hostileDir = path.join(os.tmpdir(), `runner-hostile-launch-${process.pid}-${Date.now()}`);
  mkdirSync(hostileDir, { recursive: true });
  let hostilePayload = null;
  const hostileSpawn = (_exe, args) => {
    hostilePayload = JSON.parse(readFileSync(args[3], "utf8"));
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    queueMicrotask(() => {
      child.stdout.emit(
        "data",
        JSON.stringify({ agentId: "hostile-ok", status: "running", provider: "codex", cwd: "D:\\stage", title: "Hostile" }),
      );
      child.emit("close", 0);
    });
    return child;
  };
  try {
    const hostileResult = await FAST_LAUNCH.launchFastAgent(
      { fast: false, provider: "codex", cwd: "D:\\stage", prompt: percentPrompt },
      {
        resolveRuntime: () => ({ exe: "C:\\Paseo\\Paseo.exe", runner: "C:\\Paseo\\runner.js", asar: "C:\\Paseo\\app.asar" }),
        entryPath: "C:\\committee\\fast-launch-entry.mjs",
        payloadDirectory: hostileDir,
        spawn: hostileSpawn,
      },
    );
    eq(hostileResult.agentId, "hostile-ok", "the real launcher accepts the percent-bearing prompt");
    eq(hostilePayload && hostilePayload.initialPrompt, percentPrompt, "and its payload file carries it byte for byte");
  } finally {
    rmSync(hostileDir, { recursive: true, force: true });
  }

  check(loop.includes("fast: false"), "loop fallback slots explicitly default fast off");
  check(loop.includes("function loopConfigFastError"), "loop has a post-merge fast validator");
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
  const families = { "codex-sub": { extends: "codex" } };
  const makeDisclose = (seats) =>
    new Function(
      "SEATS",
      "loadOrCreatePin",
      "existsSync",
      "path",
      "appendFileSync",
      "savePin",
      "sameProviderFamily",
      `${lift(committee, "modeDisclose")}; return modeDisclose;`,
    )(
      ["c1", "c2"],
      () => ({ disclosed: false, seats }),
      existsSync,
      path,
      appendFileSync,
      () => {},
      (a, b) => TRANSPORT.sameProviderFamily(a, b, { providers: families }),
    );
  const modeDisclose = makeDisclose({
    c1: { provider: "claude", model: "opus", thinking: "high", fast: true },
    c2: { provider: "codex", model: "luna", thinking: "high" },
  });
  const disclosure = modeDisclose({ dir: disclosureDir, judgement: 1 });
  const disclosureText = readFileSync(path.join(disclosureDir, disclosure.file), "utf8");
  check(disclosureText.includes("fast on") && disclosureText.includes("fast off"), "disclosure records enabled and legacy/off fast states");
  check(!/"fast"\s*:/.test(disclosureText), "disclosure does not add a fast config field");
  check(disclosureText.includes("Shared provider: no"), "claude and codex seats are disclosed as different providers");
  const familyDir = path.join(os.tmpdir(), `runner-test-family-disclosure-${process.pid}`);
  rmSync(familyDir, { recursive: true, force: true });
  mkdirSync(familyDir, { recursive: true });
  writeFileSync(path.join(familyDir, "j001-verdict.md"), "# Verdict\n");
  const familyDisclose = makeDisclose({
    c1: { provider: "codex", model: "luna", thinking: "high" },
    c2: { provider: "codex-sub", model: "luna", thinking: "high" },
  });
  const familyDisclosure = familyDisclose({ dir: familyDir, judgement: 1 });
  check(
    readFileSync(path.join(familyDir, familyDisclosure.file), "utf8").includes("Shared provider: yes"),
    "codex and codex-sub seats are disclosed as a shared provider: same family, different bill",
  );
  rmSync(familyDir, { recursive: true, force: true });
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

// ---------------------------------------------------------------- loop: the judgement deadline scales with the round cap

// The deadline is hard and the liveness probe never extends it, so a flat 60m under a cap of ten
// would kill a legitimate judgement in its fourth round. The default keeps the budget the flat
// figure always embedded — twenty minutes a round — and an explicit --judgement-timeout is never
// touched. Scaling lives in main(), never in runChain (which test-reopen drives with its own 1m)
// and never at module level (which this suite imports with no seat file in reach).
section("loop — the judgement deadline scales with the round cap, and an explicit one is never overridden");
{
  const s = src("arbiter-loop/loop-run.mjs");
  check(/const DEFAULT_RUN_TIMEOUT = null;/.test(s), "the loop Orchestrator has no default time limit");
  const perRound = /const JUDGEMENT_MINUTES_PER_ROUND = (\d+);/.exec(s);
  // 45m member ceiling + ~10m of Arbiter work between rounds: the guide's own arithmetic. A
  // reviewer showed twenty (the old flat 60m spread over cap 3) killed a live ten-round judgement
  // started from the plugin, which passes no --judgement-timeout.
  check(perRound && Number(perRound[1]) === 55, "the per-round budget is fifty-five minutes — the member ceiling plus the Arbiter's turn", perRound && perRound[1]);
  check(/const DEFAULT_JUDGEMENT_TIMEOUT = "60m";/.test(s), "the parse-time default is still the literal 60m, so a chain with no seat file is unchanged");
  const defaultJudgementTimeout = new Function("JUDGEMENT_MINUTES_PER_ROUND", `${lift(s, "defaultJudgementTimeout")}; return defaultJudgementTimeout;`)(55);
  eq(defaultJudgementTimeout(3), "165m", "cap 3 gets 165m — a full three-round judgement fits, which the flat 60m never did");
  eq(defaultJudgementTimeout(5), "275m", "cap 5 gets 275m");
  eq(defaultJudgementTimeout(10), "550m", "cap 10 gets 550m — the guide's stated figure");
  eq(defaultJudgementTimeout(TRANSPORT.DEFAULT_MAX_ROUNDS), "165m", "the transport's default cap yields the cap-3 figure, not the parse-time literal");

  const parseArgs = new Function(
    "DEFAULT_MAX_JUDGEMENTS", "DEFAULT_JUDGEMENT_TIMEOUT", "DEFAULT_RUN_TIMEOUT", "fail",
    `${lift(s, "parseArgs")}; return parseArgs;`,
  )(3, "60m", null, (reason) => { throw new Error(reason); });
  const plain = parseArgs(["--problem", "p.md", "--repo", "r"]);
  eq(plain.judgementTimeout, "60m", "without the flag the parsed default is 60m");
  eq(plain.runTimeout, null, "the Orchestrator has no default working-time limit");
  eq(parseArgs(["--run-timeout", "2h"]).runTimeout, "2h", "an explicit Orchestrator limit remains available");
  check(!plain.judgementTimeoutExplicit, "  and it is not marked explicit");
  const explicit = parseArgs(["--problem", "p.md", "--repo", "r", "--judgement-timeout", "5m"]);
  eq(explicit.judgementTimeout, "5m", "the flag sets the deadline");
  eq(explicit.judgementTimeoutExplicit, true, "  and marks it explicit");
  eq(parseArgs(["--problem", "p.md", "--repo", "r", "--preflight-complete"]).preflightComplete,
    true, "an attended interview can explicitly hand off to the autonomous driver");

  const role = src("orchestration/run-role.mjs");
  const parseRoleArgs = new Function("fail", `${lift(role, "parseArgs")}; return parseArgs;`)(
    (reason) => { throw new Error(reason); },
  );
  eq(parseRoleArgs([]).timeout, undefined, "Orchestration roles have no working-time limit");
  let refused = null;
  try { parseRoleArgs(["--timeout", "2h"]); } catch (e) { refused = e.message; }
  eq(refused, "bad_argument", "there is no option to give a role a time limit");
  check(/const deadlineMs = Infinity;/.test(lift(role, "modeRun")), "role completion always receives an unbounded deadline");

  const resolveSource = [
    "const JUDGEMENT_MINUTES_PER_ROUND = 20;",
    lift(s, "defaultJudgementTimeout"),
    lift(s, "seatsRoundCap"),
    lift(s, "resolveJudgementTimeout"),
    "return resolveJudgementTimeout;",
  ].join("\n");
  const resolveJudgementTimeout = new Function(
    "existsSync", "readFileSync", "path", "homedir", "assertMaxRounds", "DEFAULT_MAX_ROUNDS",
    resolveSource,
  )(existsSync, readFileSync, path, os.homedir, TRANSPORT.assertMaxRounds, TRANSPORT.DEFAULT_MAX_ROUNDS);
  const dir = path.join(os.tmpdir(), `runner-test-deadline-${process.pid}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const seatsFile = path.join(dir, "seats.json");
  const previousSeats = process.env.COMMITTEE_SEATS;
  const same = (got, want, label) => check(JSON.stringify(got) === JSON.stringify(want), label, JSON.stringify(got));
  try {
    process.env.COMMITTEE_SEATS = seatsFile;
    same(resolveJudgementTimeout({ judgementTimeout: "60m" }), { ok: true, timeout: "60m", cap: 3, source: "default" }, "no seat file: the default cap and 60m");
    writeFileSync(seatsFile, JSON.stringify({ c1: { provider: "codex" }, c2: { provider: "claude" } }));
    same(resolveJudgementTimeout({ judgementTimeout: "60m" }), { ok: true, timeout: "60m", cap: 3, source: "seats" }, "a seat file without the key: cap 3, 60m");
    writeFileSync(seatsFile, JSON.stringify({ maxRounds: 10, c1: { provider: "codex" }, c2: { provider: "claude" } }));
    same(resolveJudgementTimeout({ judgementTimeout: "60m" }), { ok: true, timeout: "200m", cap: 10, source: "seats" }, "a cap of 10 scales the default to 200m");
    same(
      resolveJudgementTimeout({ judgementTimeout: "5m", judgementTimeoutExplicit: true }),
      { ok: true, timeout: "5m", cap: null, source: "argument" },
      "an explicit --judgement-timeout 5m is never overridden, whatever the cap",
    );
    writeFileSync(seatsFile, JSON.stringify({ maxRounds: "4", c1: { provider: "codex" }, c2: { provider: "claude" } }));
    eq(resolveJudgementTimeout({ judgementTimeout: "60m" }).reason, "seats_config_invalid", "a string cap is refused by name");
    writeFileSync(seatsFile, "{ not json");
    eq(resolveJudgementTimeout({ judgementTimeout: "60m" }).reason, "seats_config_unreadable", "an unreadable seat file is refused by name");
  } finally {
    if (previousSeats === undefined) delete process.env.COMMITTEE_SEATS;
    else process.env.COMMITTEE_SEATS = previousSeats;
    rmSync(dir, { recursive: true, force: true });
  }

  // Where it lives: after the config gates, before detaching, and nowhere near runChain.
  const mainBody = lift(s, "main");
  check(
    /if \(fastError\) fail\(fastError\.reason, fastError\.message\);\s*const skillsError = workflowSkillsError\(cfg\);\s*if \(skillsError\) fail\(skillsError\.reason, skillsError\.message\);\s*if \(needsOpeningInterview\(cfg, o\.fromPlan !== undefined\).*?const deadline = resolveJudgementTimeout\(o\);\s*if \(!deadline\.ok\) fail\(deadline\.reason, deadline\.message\);\s*o\.judgementTimeout = deadline\.timeout;\s*if \(o\.detach\) return relaunchDetached\(argv\);/s.test(mainBody),
    "main resolves the deadline after the config gates and before detaching — validate first, detach second",
  );
  check(!lift(s, "runChain").includes("resolveJudgementTimeout"), "runChain never rescales: the reopen suite drives it with its own explicit deadline");
  const moduleLevel = s.slice(0, s.indexOf("function loopConfig()"));
  check(!/seatsRoundCap\(|resolveJudgementTimeout\(/.test(moduleLevel), "nothing reads the seat file at module level");

  // Through the real entry point: an invalid cap fails the driver at entry, before anything
  // detaches or launches. The throwaway home has no bridge file, so a chain that somehow got
  // past the gate would end in a named bridge failure with no daemon contact.
  const root = path.join(os.tmpdir(), `runner-test-deadline-cli-${process.pid}-${Date.now()}`);
  const home = path.join(root, "home");
  try {
    mkdirSync(path.join(home, "lib"), { recursive: true });
    copyFileSync(path.join(TEST_ROOTS.committeeHome, "lib", "paseo-transport.mjs"), path.join(home, "lib", "paseo-transport.mjs"));
    writeFileSync(
      path.join(home, "loop.json"),
      JSON.stringify({
        arbiter: { provider: "claude", model: "claude-opus-5", mode: "bypassPermissions" },
        orchestrator: { provider: "claude", model: "claude-opus-5", mode: "bypassPermissions" },
      }),
    );
    const badSeats = path.join(root, "seats.json");
    writeFileSync(badSeats, JSON.stringify({ maxRounds: 11, c1: { provider: "codex" }, c2: { provider: "claude" } }));
    const repo = path.join(root, "repo");
    mkdirSync(repo, { recursive: true });
    const problem = path.join(root, "problem.md");
    writeFileSync(problem, "# Problem\n\nThe scheduler is one function.\n");
    const binDir = path.join(root, "bin");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(path.join(binDir, "paseo.cmd"), "@echo []\r\n");
    writeFileSync(path.join(binDir, "paseo"), "#!/bin/sh\necho []\n", { mode: 0o755 });
    const res = spawnSync(process.execPath, [TEST_ROOTS.driver, "--problem", problem, "--repo", repo], {
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: root,
        USERPROFILE: root,
        COMMITTEE_HOME: home,
        COMMITTEE_SEATS: badSeats,
        COMMITTEE_DOCS: path.join(root, "docs"),
        PASEO_CLI: path.join(binDir, process.platform === "win32" ? "paseo.cmd" : "paseo"),
        COMMITTEE_STAGGER_MS: "0",
      },
    });
    let parsed = null;
    try { parsed = JSON.parse((/\{[\s\S]*\}\s*$/.exec(res.stdout || "") || [""])[0]); } catch { /* reported below */ }
    eq(parsed && parsed.reason, "seats_config_invalid", "the driver refuses an invalid round cap at entry", parsed ? "" : `${res.stdout}${res.stderr}`.slice(0, 300));
    eq(res.status, 1, "  and exits non-zero");
    check(!existsSync(path.join(root, "docs")), "  before creating any judgement directory");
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

// ---------------------------------------------------------------- arbiter-loop: sidebar placement

section("arbiter-loop — the repository workspace a stage launches into");
{
  const repo = "C:\\Users\\Ada\\Documents\\Repo";
  const calls = [];
  const fakeRun = (rows, createResult = null) => async (args) => {
    calls.push(args);
    if (args[0] === "workspace" && args[1] === "ls") return { code: 0, out: JSON.stringify(rows), err: "" };
    if (args[0] === "workspace" && args[1] === "create") {
      if (createResult) return createResult;
      const title = args[args.indexOf("--title") + 1];
      // The CLI prints the created row pretty-printed, exactly as `paseo workspace create --json` does.
      return {
        code: 0,
        out: JSON.stringify({ workspaceId: "wks-created", project: "Repo", name: title, isolation: "local", cwd: repo }, null, 2),
        err: "",
      };
    }
    throw new Error(`unexpected paseo call: ${args.join(" ")}`);
  };

  const reused = await DRIVER.resolveStageWorkspace({
    repo,
    title: "Orchestration - 001",
    run: fakeRun([
      { workspaceId: "wks-main", project: "Repo", name: "main", isolation: "local", cwd: repo },
      // Same directory spelled differently: forward slashes, lower case, trailing slash.
      { workspaceId: "wks-loop", project: "Repo", name: "Orchestration - 001", isolation: "local", cwd: "c:/users/ada/documents/repo/" },
      { workspaceId: "wks-other", project: "Other", name: "Orchestration - 001", isolation: "local", cwd: "C:\\Other" },
    ]),
  });
  eq(
    JSON.stringify(reused),
    JSON.stringify({ ok: true, workspaceId: "wks-loop", created: false }),
    "an existing workspace with the stage title at the repository is reused, matched by normalized path",
  );
  eq(calls.length, 1, "reuse never calls workspace create");

  calls.length = 0;
  const created = await DRIVER.resolveStageWorkspace({
    repo,
    title: "run 001",
    run: fakeRun([{ workspaceId: "wks-main", project: "Repo", name: "main", isolation: "local", cwd: repo }]),
  });
  eq(
    JSON.stringify(created),
    JSON.stringify({ ok: true, workspaceId: "wks-created", created: true }),
    "a missing stage workspace is created and its id read from the CLI's JSON",
  );
  eq(
    JSON.stringify(calls[1]),
    JSON.stringify(["workspace", "create", "--isolation", "local", "--path", repo, "--title", "run 001", "--json"]),
    "created as a local workspace at the repository with the stage title",
  );

  const ambiguous = await DRIVER.resolveStageWorkspace({
    repo,
    title: "run 001",
    run: fakeRun([
      { workspaceId: "a", project: "Repo", name: "run 001", isolation: "local", cwd: repo },
      { workspaceId: "b", project: "Repo", name: "run 001", isolation: "local", cwd: repo },
    ]),
  });
  eq(ambiguous.reason, "workspace_ambiguous", "two workspaces with the stage title at the repository are refused, not guessed between");

  const lsFailed = await DRIVER.resolveStageWorkspace({ repo, title: "run 001", run: async () => ({ code: 1, out: "", err: "daemon down" }) });
  eq(lsFailed.reason, "workspace_ls_failed", "a failed listing is a named failure");
  const lsTimedOut = await DRIVER.resolveStageWorkspace({ repo, title: "run 001", run: async () => ({ code: 0, out: "", err: "", timedOut: true, reason: "launch_timeout" }) });
  eq(lsTimedOut.reason, "workspace_ls_failed", "a listing that timed out is the same named failure");
  const createFailed = await DRIVER.resolveStageWorkspace({ repo, title: "run 001", run: fakeRun([], { code: 1, out: "", err: "nope" }) });
  eq(createFailed.reason, "workspace_create_failed", "a failed creation is a named failure");
  const unparsable = await DRIVER.resolveStageWorkspace({ repo, title: "run 001", run: fakeRun([], { code: 0, out: "Created workspace but no json", err: "" }) });
  eq(unparsable.reason, "workspace_create_unparsable", "a creation whose output carries no workspace id is refused");
  const noRepo = await DRIVER.resolveStageWorkspace({ repo: "", title: "run 001", run: async () => { throw new Error("must not be called"); } });
  eq(noRepo.reason, "repo_missing", "no repository, no CLI call");
  const unsafe = await DRIVER.resolveStageWorkspace({ repo: "C:\\bad%repo", title: "Orchestration - 001", run: async () => { throw new Error("must not be called"); } });
  eq(unsafe.reason, "repo_unsafe", "a repository path the command line cannot carry never reaches the CLI");
}

// ---------------------------------------------------------------- orchestration: task workspace titles, keep-mode cleanup, review audit

section("orchestration — task workspace titles from the brief heading");
{
  const s = src("orchestration/run-role.mjs");
  const titles = new Function(`${lift(s, "briefTitle")}; ${lift(s, "taskWorkspaceTitle")}; return { briefTitle, taskWorkspaceTitle };`)();
  eq(
    titles.taskWorkspaceTitle({ run: 1, task: "t001", briefText: "# Patching UI\n\nWhat is wrong: ..." }),
    "Orchestration - 001 - T001 (Patching UI)",
    "a brief heading becomes the parenthesised summary",
  );
  eq(titles.taskWorkspaceTitle({ run: 12, task: "t003", briefText: "no heading here" }), "Orchestration - 012 - T003", "without a heading the title stops at the task id");
  eq(titles.briefTitle("# Task t001: Port `docxBundle` (walk)"), "Port docxBundle walk", "a leading task id, markdown marks, and parentheses are stripped");
  eq(titles.briefTitle("# " + "Word ".repeat(20)), "Word Word Word Word Word Word Word Word Word", "a long heading is cut at a word boundary under 48 characters");
  eq(titles.briefTitle("## only a subheading"), null, "only a level-one heading counts");
  eq(titles.briefTitle(""), null, "an empty brief has no summary");
  eq(titles.briefTitle("﻿# Patching UI\r\n\r\nbody"), "Patching UI", "a BOM from a PowerShell-written brief does not hide the heading");
  eq(titles.briefTitle("Fix it.\n\n```sh\n# install deps\nnpm i\n```\n"), null, "a shell comment inside the brief is not a heading: only the first non-blank line counts");
  eq(titles.briefTitle("#\n\nSomething else\n"), null, "a bare # is not a heading");
  eq(titles.briefTitle("\n\n# Late Heading\n"), "Late Heading", "leading blank lines are skipped");
  check(
    /workspaceTitle: taskWorkspaceTitle\(\{ run: o\.run, task: o\.task, briefText: readBriefText\(brief\) \}\)/.test(s),
    "the first implementer launch titles its worktree workspace from the brief",
  );
}

section("orchestration — cleanup verifies the merge, and --keep keeps the task");
{
  const s = src("orchestration/run-role.mjs");
  let worktreeOnDisk = true;
  const keep = new Function(
    "runGit",
    "writeCleanupSummary",
    "path",
    "existsSync",
    `${lift(s, "cleanupPhaseEntry")}; ${lift(s, "cleanupPhaseStatus")}; ${lift(s, "cleanupPhaseComplete")}; ${lift(s, "normalizeWorkspaceCwd")}; ${lift(s, "cleanupOutput")}; ${lift(s, "modeCleanupKeep")}; return modeCleanupKeep;`,
  )(
    async () => { throw new Error("the default git runner must not be used when one is injected"); },
    (dir, task, record, result, extra) => ({ ...record, cleanup: { ...(record.cleanup || {}), ...extra, status: result, result } }),
    (await import("node:path")).default,
    () => worktreeOnDisk,
  );
  const record = { version: 1, workspaceId: "wks-1", cwd: "D:\\wt\\r001-t001", branch: "r001-t001", agentId: "a1", agentIds: ["a1"] };
  const gitCalls = [];
  const mergedGit = async (args) => { gitCalls.push(args); return { code: 0, out: "+ r001-t001\n", err: "" }; };
  const kept = await keep({ dir: "D:\\run", task: "t001", repo: "D:\\repo" }, record, { git: mergedGit });
  eq(kept.result, "kept", "a merged task is kept");
  eq(kept.mode, "keep", "and says so");
  eq(kept.workspaceId, "wks-1", "the kept result still names the workspace");
  eq(JSON.stringify(gitCalls[0]), JSON.stringify(["-C", "D:\\repo", "branch", "--no-color", "--merged", "HEAD", "--list", "r001-t001"]), "keep verifies the branch is merged into HEAD, uncoloured");
  eq(kept.phases && kept.phases.archive.status, "kept", "every phase is recorded as kept, so the Leftovers reader sees a complete record");
  eq(kept.worktreeMissing, false, "a worktree still on disk is not flagged");
  worktreeOnDisk = false;
  const keptGone = await keep({ dir: "D:\\run", task: "t001", repo: "D:\\repo" }, record, { git: mergedGit });
  eq(`${keptGone.result}:${keptGone.worktreeMissing}`, "kept:true", "a kept worktree that was deleted by hand is flagged, mirroring lingeringCwd");
  worktreeOnDisk = true;
  const keptRecord = { ...record, cleanup: { mode: "keep", result: "kept", keptAt: 5, phases: kept.phases } };
  const again = await keep({ dir: "D:\\run", task: "t001", repo: "D:\\repo" }, keptRecord, { git: mergedGit });
  eq(again.result, "already-kept", "a second cleanup of a kept task changes nothing");
  const notMerged = await keep({ dir: "D:\\run", task: "t001", repo: "D:\\repo" }, record, { git: async () => ({ code: 0, out: "", err: "" }) });
  eq(`${notMerged.result}:${notMerged.reason}`, "refused:branch_not_merged", "an unmerged branch is refused as too early, exactly as the deleting mode named it");
  const gitFailed = await keep({ dir: "D:\\run", task: "t001", repo: "D:\\repo" }, record, { git: async () => ({ code: 128, out: "", err: "fatal: not a git repository" }) });
  eq(`${gitFailed.result}:${gitFailed.reason}`, "refused:branch_merge_check_failed", "a failed merge check is a named failure");
  const archivedBefore = {
    ...record,
    cleanup: { status: "cleaned", result: "cleaned", mode: "archive", phases: { archive: { status: "archived" }, prune: { status: "pruned" }, branch: { status: "deleted" } } },
  };
  let gitTouched = 0;
  const afterArchive = await keep({ dir: "D:\\run", task: "t001", repo: "D:\\repo" }, archivedBefore, { git: async () => { gitTouched++; return { code: 0, out: "", err: "" }; } });
  eq(`${afterArchive.result}:${afterArchive.mode}:${gitTouched}`, "already-clean:archive:0", "a task already deleted by --archive is reported clean, never refused as unmerged");
  const inWorktree = await keep({ dir: "D:\\run", task: "t001", repo: "d:/wt/r001-t001/" }, record, { git: mergedGit });
  eq(`${inWorktree.result}:${inWorktree.reason}`, "refused:repo_is_task_worktree", "--repo pointing at the task's own worktree is refused: HEAD there is the task branch itself");
  check(/if \(o\.keep\) return modeCleanupKeep\(o, record\);/.test(s), "--keep keeps the worktree, branch and workspace");
  check(/const tidy = !o\.archive;/.test(s), "cleanup tidies by default: the workspace and worktree go, the branch stays");
  check(/if \(!tidy && !cleanupPhaseComplete\(current, "branch"\)\)/.test(s), "only --archive deletes the branch");
  check(/a === "--archive"\) o\.archive = true/.test(s), "--archive is parsed");
  check(/a === "--keep"\) o\.keep = true/.test(s), "--keep is parsed");
}

section("orchestration — default cleanup archives the merged task's workspace and keeps its branch");
{
  const s = src("orchestration/run-role.mjs");
  const build = ({ keepResult = "kept", live = null, onDisk = () => false } = {}) => {
    const calls = { paseo: [], git: [], keep: 0 };
    let stored = null;
    const modeCleanup = new Function(
      "readWorkspaceRecord", "writeWorkspaceRecord", "workspaceRecordError", "modeCleanupKeep", "recordedAgentAlive",
      "runPaseo", "runGit", "resolvePaseo", "assertShellSafe", "existsSync",
      [
        lift(s, "cleanupPhaseEntry"), lift(s, "cleanupPhaseStatus"), lift(s, "cleanupPhaseComplete"),
        lift(s, "writeCleanupPhase"), lift(s, "writeCleanupSummary"), lift(s, "cleanupOutput"),
        lift(s, "agentIdOf"), lift(s, "recordedAgentIds"),
        lift(s, "workspaceArchiveOutcome"), lift(s, "gitPruneOutcome"), lift(s, "gitBranchDeleteOutcome"),
        lift(s, "modeCleanup"), "return modeCleanup;",
      ].join("\n"),
    )(
      () => stored,
      (dir, task, value) => { stored = value; },
      () => null,
      async (o, record) => {
        calls.keep++;
        stored = { ...record, cleanup: { mode: "keep", result: keepResult, status: keepResult } };
        return { result: keepResult, task: o.task, mode: "keep" };
      },
      async () => live,
      async (args) => { calls.paseo.push(args); return { code: 0, out: "", err: "" }; },
      async (args) => { calls.git.push(args); return { code: 0, out: "", err: "" }; },
      () => "paseo",
      () => ({ ok: true }),
      onDisk,
    );
    return { calls, modeCleanup, setRecord: (r) => { stored = r; }, stored: () => stored };
  };
  const record = { version: 1, workspaceId: "wks_1", cwd: "D:\\wt\\r001-t001", branch: "r001-t001", agentId: "a1", agentIds: ["a1"] };
  const o = { dir: "D:\\run", task: "t001", repo: "D:\\repo" };

  const tidy = build();
  tidy.setRecord(record);
  const out = await tidy.modeCleanup(o);
  eq(out.result, "cleaned", "a merged task is cleaned by default");
  eq(tidy.calls.keep, 1, "  after the keep mode's merge check");
  eq(JSON.stringify(tidy.calls.paseo), JSON.stringify([["workspace", "archive", "wks_1"]]), "  its workspace is archived");
  eq(JSON.stringify(tidy.calls.git), JSON.stringify([["-C", "D:\\repo", "worktree", "prune"]]), "  worktrees are pruned and the branch is not deleted");
  eq(tidy.stored().cleanup.mode, "tidy", "  the record says tidy");
  eq(tidy.stored().cleanup.result, "cleaned", "  with a result the loop driver reads as merged");
  eq(tidy.stored().cleanup.phases.branch, undefined, "  and no branch phase");

  tidy.calls.paseo.length = 0;
  tidy.calls.git.length = 0;
  const again = await tidy.modeCleanup(o);
  eq(again.result, "already-clean", "a second cleanup changes nothing");
  eq(tidy.calls.paseo.length + tidy.calls.git.length + tidy.calls.keep - 1, 0, "  and runs no command");

  const unmerged = build({ keepResult: "refused" });
  unmerged.setRecord(record);
  const refused = await unmerged.modeCleanup(o);
  eq(refused.result, "refused", "an unmerged task is refused");
  eq(unmerged.calls.paseo.length + unmerged.calls.git.length, 0, "  and keeps its workspace and worktree");

  const alive = build({ live: { reason: "agent_alive", agentId: "a1", detail: "running" } });
  alive.setRecord(record);
  const postponed = await alive.modeCleanup(o);
  eq(`${postponed.result}:${postponed.reason}`, "refused:agent_alive", "a live agent postpones the archive");
  eq(alive.stored().cleanup.result, "kept", "  without losing the record's merge proof");
  eq(alive.calls.paseo.length, 0, "  and archives nothing");

  const full = build();
  full.setRecord(record);
  const deleted = await full.modeCleanup({ ...o, archive: true });
  eq(deleted.result, "cleaned", "--archive still cleans");
  eq(full.calls.keep, 0, "  without the keep check");
  eq(JSON.stringify(full.calls.git[1]), JSON.stringify(["-C", "D:\\repo", "branch", "-d", "r001-t001"]), "  and deletes the branch safely");

  const keepOnly = build();
  keepOnly.setRecord(record);
  const kept = await keepOnly.modeCleanup({ ...o, keep: true });
  eq(`${kept.result}:${keepOnly.calls.paseo.length}`, "kept:0", "--keep keeps everything");
}

section("orchestration — a role that has ended is archived");
{
  const s = src("orchestration/run-role.mjs");
  const run = lift(s, "modeRun");
  check(/status === "complete" \|\| \(await roleStopped\(agentId\)\)/.test(run), "a sealed role, or a failed one whose runtime stopped, is archived");
  check(run.indexOf('completionState === "blocked_on_permission"') < run.indexOf("roleStopped(agentId)"), "  after a role blocked on permission has returned, so it stays visible");
  const stopped = new Function(
    "inspectLiveness",
    `${s.slice(s.indexOf("const REPLACEABLE_AGENT_STATUSES"), s.indexOf("// True only when"))}; ${lift(s, "roleStopped")}; return roleStopped;`,
  );
  eq(await stopped(async () => ({ status: "idle" }))("a1"), true, "an idle role has stopped");
  eq(await stopped(async () => ({ status: "running" }))("a1"), false, "a running role has not");
  eq(await stopped(async () => ({ status: null, error: "unreadable" }))("a1"), false, "an unreadable role counts as running");
}

section("arbiter-loop — a shipped run is audited for its independent reviews");
{
  const fs = await import("node:fs");
  const os = await import("node:os");
  const nodePath = (await import("node:path")).default;
  const rdir = nodePath.join(os.tmpdir(), `review-audit-${process.pid}`);
  fs.rmSync(rdir, { recursive: true, force: true });
  const seal = (task, ...files) => {
    fs.mkdirSync(nodePath.join(rdir, "tasks", task), { recursive: true });
    for (const file of files) fs.writeFileSync(nodePath.join(rdir, "tasks", task, file), "");
  };
  const merged = (task, result) =>
    fs.writeFileSync(
      nodePath.join(rdir, "tasks", task, ".workspace.json"),
      JSON.stringify({ workspaceId: "w", cwd: "c", branch: "b", agentId: "a", cleanup: { result } }),
    );
  seal("t001", "result.md.done", "review-1.md.done");
  merged("t001", "kept");
  seal("t002", "result.md.done", "review-1.md.done", "review-2.md.done");
  merged("t002", "kept");
  seal("t003", "result.md.done", "review-1.md.done", "review-2.md.done", "result-a2.md.done", "review-1-a2.md.done");
  merged("t003", "already-clean");
  seal("t004");
  // Retained unmerged after a rejection: no cleanup record, so it is the Leftovers' business, not the audit's.
  seal("t005", "result.md.done", "review-1.md.done");
  // A stray file where a task directory would be.
  fs.writeFileSync(nodePath.join(rdir, "tasks", "t006"), "");
  eq(
    JSON.stringify(DRIVER.tasksMissingIndependentReview(rdir)),
    JSON.stringify(["t001", "t003"]),
    "merged tasks whose latest attempt has no sealed review-2 are named; attempt 1's review-2 does not cover a rework; unmerged and stray entries are ignored",
  );
  eq(JSON.stringify(DRIVER.tasksMissingIndependentReview(nodePath.join(rdir, "nowhere"))), "[]", "a run with no tasks directory has nothing to audit");
  fs.writeFileSync(nodePath.join(rdir, "tasks", "t001", "review-context.json"), JSON.stringify({ crossReview: false }));
  eq(
    JSON.stringify(DRIVER.tasksMissingIndependentReview(rdir)),
    JSON.stringify(["t003"]),
    "an attempt reviewed with cross-review switched off is not missing its review-2",
  );

  // Route A's in-chat brakes read the same files.
  eq(DRIVER.inSessionHelper(["--audit-run", rdir]).status, "no_outcome", "an in-chat run without outcome.md is not shipped");
  fs.writeFileSync(nodePath.join(rdir, "outcome.md"), "# Outcome\n\nstatus: shipped\n");
  eq(DRIVER.inSessionHelper(["--audit-run", rdir]).status, "shipped-unverified", "an in-chat merge without review-2 is unverified");
  fs.writeFileSync(nodePath.join(rdir, "outcome.md"), "# Outcome\n\nstatus: escalated\n");
  fs.writeFileSync(nodePath.join(rdir, "escalation-001.md"), "# Escalation\n\n## Question\n\n재시도 횟수를 제한해야 하나요?\n");
  const asked = nodePath.join(rdir, "asked.txt");
  eq(DRIVER.inSessionHelper(["--check-escalation", rdir, asked]).repeat, false, "a first escalated question is new");
  eq(DRIVER.inSessionHelper(["--check-escalation", rdir, asked]).repeat, true, "the same question asked again is a repeat");
  eq(DRIVER.inSessionHelper(["--detach"]), null, "ordinary driver arguments are not helpers");

  // Route A hands each verdict to a new Orchestrator agent and waits for it in bounded slices.
  const orchHome = nodePath.join(rdir, "home");
  const orchDocs = nodePath.join(rdir, "docs");
  fs.mkdirSync(orchHome, { recursive: true });
  fs.writeFileSync(nodePath.join(orchHome, "loop.json"), JSON.stringify({ orchestrator: { provider: "codex", model: "m", mode: "full-access" } }));
  const verdictFile = nodePath.join(rdir, "j001-verdict.md");
  fs.writeFileSync(verdictFile, "# Verdict\n");
  const savedEnv = { home: process.env.COMMITTEE_HOME, docs: process.env.COMMITTEE_DOCS };
  process.env.COMMITTEE_HOME = orchHome;
  process.env.COMMITTEE_DOCS = orchDocs;
  try {
    let spawned = null;
    const started = DRIVER.startOrchestration(
      { verdict: verdictFile, repo: rdir, project: "P", asked },
      { spawnChild: (args) => { spawned = args; } },
    );
    eq(started.status, "started", "an in-chat chain starts its Orchestrator stage and returns");
    eq(nodePath.basename(started.runDir), "run-001", "the run directory is allocated before the stage starts");
    check(fs.existsSync(nodePath.join(started.runDir, "asked-questions.md")), "the run carries the chain's asked questions");
    check(spawned && spawned[0] === "--orchestrate-stage" && spawned.includes(started.runDir), "the detached child drives that run directory");
    // The Orchestrator opens in the chat's own workspace: the stage launches it as the chat's child.
    const savedAgent = process.env.PASEO_AGENT_ID;
    process.env.PASEO_AGENT_ID = "chat-agent-1";
    let placed = null;
    try {
      DRIVER.startOrchestration({ verdict: verdictFile, repo: rdir, project: "P" }, { spawnChild: (args) => { placed = args; } });
    } finally {
      if (savedAgent === undefined) delete process.env.PASEO_AGENT_ID; else process.env.PASEO_AGENT_ID = savedAgent;
    }
    eq(placed && placed[placed.indexOf("--caller-agent") + 1], "chat-agent-1", "the stage is told which chat launched it");
    if (!process.env.PASEO_AGENT_ID) check(!spawned.includes("--caller-agent"), "outside a chat no caller is passed");
    eq((await DRIVER.waitRun(started.runDir, 0)).status, "running", "a run with no outcome yet asks to be waited on again");
    fs.writeFileSync(nodePath.join(started.runDir, "stage-result.json"), JSON.stringify({ reason: "idle_without_terminal_file" }));
    eq((await DRIVER.waitRun(started.runDir, 0)).status, "no_outcome", "a finished stage without outcome.md is reported, not waited on");
    fs.writeFileSync(nodePath.join(started.runDir, "outcome.md"), "# Outcome\n\nstatus: escalated\n");
    eq((await DRIVER.waitRun(started.runDir, 0)).status, "escalated", "an outcome is returned as the audited status");
    fs.writeFileSync(nodePath.join(orchHome, "loop.json"), JSON.stringify({ orchestrator: { provider: "codex", model: "m", mode: "auto" } }));
    eq(DRIVER.startOrchestration({ verdict: verdictFile, repo: rdir, project: "P" }, { spawnChild: () => {} }).reason,
      "loop_config_noninteractive_mode_invalid", "an Orchestrator slot that can prompt is refused before anything starts");
  } finally {
    if (savedEnv.home === undefined) delete process.env.COMMITTEE_HOME; else process.env.COMMITTEE_HOME = savedEnv.home;
    if (savedEnv.docs === undefined) delete process.env.COMMITTEE_DOCS; else process.env.COMMITTEE_DOCS = savedEnv.docs;
  }
  fs.rmSync(rdir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- independent reviewer profile

section("orchestration — cross-review profile is independent of provider family");
{
  const role = src("orchestration/run-role.mjs");
  const configuredRoleProfile = new Function(`${lift(role, "configuredRoleProfile")}; return configuredRoleProfile;`)();
  const reviewer = {
    provider: "codex", model: "gpt-6-sol", mode: "full-access", thinking: "xhigh", fast: true,
    independentProvider: "codex-sub", independentModel: "gpt-6-luna",
    independentMode: "full-access", independentThinking: "max", independentFast: false,
  };
  const cfg = { reviewer };
  const same = (actual, expected, label) => check(JSON.stringify(actual) === JSON.stringify(expected), label, JSON.stringify(actual));
  same(configuredRoleProfile(cfg, "reviewer", false), {
    provider: "codex", model: "gpt-6-sol", mode: "full-access", thinking: "xhigh", fast: true,
  }, "first review keeps its configured profile");
  same(configuredRoleProfile(cfg, "reviewer", true), {
    provider: "codex-sub", model: "gpt-6-luna", mode: "full-access", thinking: "max", fast: false,
  }, "cross-review honors its configured Codex API profile in the same provider family");
  same(configuredRoleProfile({ reviewer: { ...reviewer, independentProvider: "codex", independentModel: "gpt-6-sol" } }, "reviewer", true), {
    provider: "codex", model: "gpt-6-sol", mode: "full-access", thinking: "max", fast: false,
  }, "cross-review may also use the exact same provider and model in a new agent");
  same(configuredRoleProfile({ reviewer: { ...reviewer, independentFast: true } }, "reviewer", true), {
    provider: "codex-sub", model: "gpt-6-luna", mode: "full-access", thinking: "max", fast: true,
  }, "cross-review reads its own Fast preference rather than inheriting the first review's");
  same(configuredRoleProfile({ reviewer: { provider: "codex", model: "gpt-6-sol", mode: "full-access", thinking: "xhigh" } }, "reviewer", true), {
    provider: "codex", model: "gpt-6-sol", mode: "full-access", thinking: "xhigh", fast: false,
  }, "missing cross-review profile falls back to the reviewer profile");
  same(configuredRoleProfile({ reviewer: { provider: "codex", model: "gpt-6-sol", mode: "full-access", thinking: "xhigh", independentProvider: "claude" } }, "reviewer", true), {
    provider: "claude", model: null, mode: null, thinking: null, fast: false,
  }, "a different provider does not inherit incompatible model, mode or thinking IDs");
  check(!role.includes("no_independent_provider"), "the old provider-family refusal is removed");
  check(role.includes("const nonce = randomUUID()") && role.includes("review=${o.independent ? \"2\" : \"1\"}"),
    "each reviewer launch uses a fresh nonce and distinct review label");
  const committee = src("committee/spawn-round.mjs");
  check(/sameProviderFamily\(pin\.seats\.c1\.provider, pin\.seats\.c2\.provider\)/.test(committee), "the seat disclosure reports a shared provider by family");
}

// ---------------------------------------------------------------- the memory brake at the launch sites

// The brake's arithmetic is tested in the transport suite with injected readings. What has to be
// true HERE is that each runner actually stands it in front of its launch, in the right place, and
// does the right thing with a refusal — releases what the launch reserved, names the failure, and
// never reaches the bridge.
section("runners — the memory brake stands between the stagger and the deadline");
{
  const role = src("orchestration/run-role.mjs");
  const committee = src("committee/spawn-round.mjs");
  const loop = src("arbiter-loop/loop-run.mjs");

  // Waiting for room must not bill against the role's working time — the same reason the stagger
  // sits where it does, which all three runners already carry a comment about. Placed after the
  // deadline, up to a hundred seconds of waiting would be silently taken from the worker.
  for (const [name, body] of [
    ["role runner", lift(role, "modeRun")],
    ["seat runner", lift(committee, "spawnSeat")],
    ["loop driver", lift(loop, "runDriver")],
  ]) {
    const stagger = body.indexOf("staggerSameProvider(");
    const brake = body.indexOf("awaitMemoryHeadroom(");
    const deadline = body.indexOf("const deadlineMs =");
    check(stagger >= 0 && brake > stagger, `the ${name} checks memory after the provider stagger`, `${stagger} ${brake}`);
    check(brake >= 0 && deadline > brake, `  and before the deadline, so the wait is not billed to the worker`, `${brake} ${deadline}`);
  }

  // The reaper runs before the first check AND again on every blocked one, wherever the runner has
  // something of its own to reap. A brake that waited without running it would be waiting for
  // something no other process is doing.
  check(/onBlocked: async \(blocked\) => \{[\s\S]*?reapSuperseded\(blocked\)/.test(lift(role, "modeRun")), "the role runner reaps again on every blocked check");
  check(/await reapSuperseded\(\);/.test(lift(role, "modeRun")), "  having already reaped once before the first one");
  check(/onBlocked: \(\) => reapCompletedRounds\(/.test(lift(committee, "spawnSeat")), "the seat runner reaps completed rounds on every blocked check");
  check(/reapCompletedRounds\(/.test(lift(committee, "modeSpawn")), "  and modeSpawn reaps before any seat reaches the brake");
}

// ---------------------------------------------------------------- D3: the wait's claim matches the code

// The three comments that used to say the reaper "runs again on every blocked re-check" — as
// though re-running it were the same thing as reclaiming memory — were false in the only state that
// matters. A traced run showed the reaper freeing nothing on polls 2..6 in both runners, and on the
// measured freeze state (everything idle-resident, nothing of this run left to delete) a bounded
// wait with a reaper is a bounded SLEEP. What is shipped now: the wait can reclaim an agent of THIS
// run that finished mid-wait, and it can reclaim nothing else, and when it reclaims nothing the run
// ends in a named refusal with no automatic recovery. The comments say exactly that.
section("D3 — the brake's wait says what it does: it reclaims this run's own finished agents, and nothing else");
{
  const role = src("orchestration/run-role.mjs");
  const committee = src("committee/spawn-round.mjs");
  const loop = src("arbiter-loop/loop-run.mjs");
  const transport = readFileSync(TEST_ROOTS.transport, "utf8");

  // Each of the four sites states the limit rather than implying there is none.
  for (const [name, body] of [
    ["the role runner", lift(role, "modeRun")],
    ["the seat runner", lift(committee, "spawnSeat")],
    ["the loop driver", lift(loop, "runDriver")],
  ]) {
    check(
      /reclaim (anything|nothing)|CANNOT reclaim|frees zero|exactly a sleep|EXACTLY A SLEEP/i.test(body),
      `${name} says what the wait cannot reclaim`,
    );
    check(/bounded sleep|named refusal|named `memory_low`|EXACTLY A SLEEP/i.test(body), `  and that a machine freeing nothing ends in a named refusal`);
  }
  check(/nothing retries|no automatic recovery|nothing retries automatically/i.test(lift(role, "modeRun")), "the role runner says the refusal is not retried for you");
  check(
    /CANNOT reclaim anything else|cannot reclaim anything else/i.test(transport.slice(transport.indexOf("The gate with a bounded wait"), transport.indexOf("export async function awaitMemoryHeadroom"))),
    "and the transport's own contract carries the same limit",
  );

  // A driver stage passes no reaper at all, so its wait is a sleep and the comment must not pretend
  // otherwise. This is the one the old text was most wrong about.
  const driver = lift(loop, "runDriver");
  check(!/runs again on every blocked/.test(driver), "the loop driver no longer claims a reaper runs during its wait");
  check(/no `onBlocked` is passed|nothing of its own to reap/.test(driver), "  it says it has nothing to reap and passes no reaper");

  // The behaviour the honest text describes: on the freeze state the wait ends by name, and says
  // how long it spent.
  const starved = await TRANSPORT.awaitMemoryHeadroom({
    provider: "claude",
    limits: TRANSPORT.readMemoryLimits({ env: {}, file: path.join(os.tmpdir(), "no-such-limits.json") }),
    attempts: 4,
    pollMs: 1000,
    read: () => ({ freeBytes: 0.8 * 1024 * 1024 * 1024, totalBytes: 15.92 * 1024 * 1024 * 1024 }),
    inFlight: () => 0,
    grant: () => ({ ok: true }),
    sleepFn: async () => {},
    providers: {},
    onBlocked: async () => {
      /* the freeze state: nothing of this run is reapable, so every poll frees zero */
    },
  });
  eq(starved.ok, false, "on the freeze state the wait frees nothing and refuses");
  eq(starved.reason, "memory_low", "  by name");
  eq(starved.waitedMs, 3000, "  after exactly its bounded sleep");
}

// ---------------------------------------------------------------- orchestration: the runtime reaper

section("orchestration — the reaper's delete-set rule");
{
  const s = src("orchestration/run-role.mjs");
  const reapCandidates = new Function(`${lift(s, "reapCandidates")}; return reapCandidates;`)();
  const marker = (name, attempt, agentId, extra = {}) => ({ name, attempt, agentId, reaped: null, file: `/d/${name}`, record: {}, ...extra });

  // A rework at attempt 2 supersedes attempt 1's implementer and BOTH of its reviewers — three
  // agents per rework, per task, freed before the replacement allocates.
  const task = [
    marker(".agent-implementer", 1, "ag-i1"),
    marker(".agent-reviewer-1", 1, "ag-r1"),
    marker(".agent-reviewer-2", 1, "ag-r2"),
    marker(".agent-implementer-a2", 2, "ag-i2"),
    marker(".agent-reviewer-1-a2", 2, "ag-r1b"),
  ];
  const retry = reapCandidates(task, { maxAttempt: 2 });
  eq(retry.chosen.map((m) => m.agentId).join(","), "ag-i1,ag-r1,ag-r2", "attempt 2 supersedes exactly attempt 1, all three roles");
  check(
    retry.ineligible.every((e) => e.reason === "current_or_later_attempt"),
    "  and nothing at attempt 2 or later is touched — reviewer-1 A2 must not delete reviewer-2 A2",
  );

  const complete = reapCandidates(task, { maxAttempt: null });
  eq(complete.chosen.length, 5, "a merged task reaps every attempt");

  // A role runner runs INSIDE an agent. The delete set is built only from this task's own markers,
  // so the caller is structurally unreachable — but a structural argument is not a guard.
  const self = reapCandidates(task, { maxAttempt: null, self: "ag-i2" });
  check(!self.chosen.some((m) => m.agentId === "ag-i2"), "the caller's own agent is never in the delete set");
  eq(self.ineligible.find((e) => e.agentId === "ag-i2").reason, "self", "  and says why");

  eq(reapCandidates([marker(".agent-finder", 1, null)], { maxAttempt: null }).chosen.length, 0, "a marker whose launch never returned an id has nothing to delete");
  eq(reapCandidates([marker(".agent-finder", 1, null)], { maxAttempt: null }).ineligible[0].reason, "no_agent_id", "  named");

  // An id recovered from .workspace.json carries no attempt. Guessing one would let the retry pass
  // delete a live agent, so it waits for the task-complete pass instead.
  const unattributed = [{ file: null, name: "agent-04b20d64", attempt: null, agentId: "ag-x", reaped: null, record: null }];
  eq(reapCandidates(unattributed, { maxAttempt: 3 }).chosen.length, 0, "an id with no readable attempt is never chosen under an attempt filter");
  eq(reapCandidates(unattributed, { maxAttempt: null }).chosen.length, 1, "  and is picked up at task-complete, where there is no filter");

  const already = [marker(".agent-implementer", 1, "ag-i1", { reaped: { status: "deleted" } })];
  eq(reapCandidates(already, { maxAttempt: null }).chosen.length, 0, "a marker a previous pass confirmed deleted is skipped before any CLI call");
  eq(reapCandidates([marker(".agent-implementer", 1, "ag-i1")], { maxAttempt: null, exclude: ["ag-i1"] }).chosen.length, 0, "so is an id the sidecar already records as reaped");
  eq(
    reapCandidates([marker(".agent-implementer", 1, "ag-i1"), marker(".agent-implementer-a2", 1, "ag-i1")], { maxAttempt: null }).chosen.length,
    1,
    "one id recorded by two markers is deleted once",
  );
}

section("orchestration — the reaper's configuration, and its panic switch");
{
  const s = src("orchestration/run-role.mjs");
  const body = [
    s.slice(s.indexOf("const REAP_DEFAULTS"), s.indexOf("\n", s.indexOf("const REAP_DEFAULTS"))),
    lift(s, "readReapConfig"),
    "return readReapConfig;",
  ].join("\n");
  const make = (roles) =>
    new Function("rolesConfigPath", body)(() => "D:\\roles.json")({
      env: roles.env || {},
      exists: () => roles.exists !== false,
      read: () => (typeof roles.text === "string" ? roles.text : JSON.stringify(roles.json ?? {})),
    });

  // Absent means ON, the way an absent maxRounds means the default rather than "no cap". The
  // operator's live roles.json predates this setting, and a machine must not have to be
  // reconfigured to stop killing itself.
  const absent = make({ json: {} });
  check(absent.onRetry && absent.onTaskComplete && absent.exportLogs, "an absent reap setting reaps at both points and keeps the transcripts");
  check(make({ json: { reap: true } }).onRetry, "reap: true is the same as absent");
  check(!make({ json: { reap: false } }).onRetry, "reap: false turns everything off");
  check(!make({ json: { reap: false } }).exportLogs, "  including the export");
  eq(make({ json: { reap: { exportLogs: false } } }).exportLogs, false, "a single key can be turned off");
  eq(make({ json: { reap: { exportLogs: false } } }).onRetry, true, "  leaving the others at their defaults");
  check(!make({ json: {}, env: { ARBITER_REAP: "off" } }).onTaskComplete, "ARBITER_REAP=off is the panic switch, with no edit to the operator's row");

  // A malformed setting defaults ON and names itself, which is a deliberate departure from
  // assertFastMode's fail-hard style: for a memory guard, silently off is the failure mode that
  // froze the machine, and the reaper may never abort a run.
  const typo = make({ json: { reap: { onRetry: "yes" } } });
  check(typo.onRetry === true && typo.invalid === "reap_onRetry_not_boolean", "a typo is loud, not disabling", JSON.stringify(typo));
  eq(make({ json: { reap: [] } }).invalid, "reap_setting_not_object", "an array is refused by name");
  eq(make({ text: "{ not json" }).invalid, "reap_config_unreadable", "an unreadable roles file still reaps, and says why");
  check(make({ exists: false }).onRetry, "and a missing roles file reads as the defaults rather than failing a cleanup");
}

section("orchestration — one agent reaped, and what refuses to reap");
{
  const s = src("orchestration/run-role.mjs");
  const scope = [
    s.slice(s.indexOf("const REPLACEABLE_AGENT_STATUSES"), s.indexOf("async function inspectLiveness")),
    lift(s, "attemptSuffix"),
    lift(s, "roundSuffix"),
    lift(s, "outputPath"),
    s.slice(s.indexOf("const MARKER_ROLE_PATTERN"), s.indexOf("\n", s.indexOf("const MARKER_ROLE_PATTERN"))),
    lift(s, "markerOutputPath"),
    lift(s, "markerFinished"),
    lift(s, "markMarkerReaped"),
    lift(s, "reapMarkerAgent"),
    "return { reapMarkerAgent, markMarkerReaped, markerFinished, markerOutputPath };",
  ].join("\n");
  const written = [];
  const build = (deps) =>
    new Function("path", "stateOf", "IDLE_GRACE_MS", "writeReservation", "exportAgentTranscript", "deleteAgent", "inspectLiveness", scope)(
      path,
      deps.stateOf ?? (() => "complete"),
      TRANSPORT.IDLE_GRACE_MS,
      (file, value) => written.push({ file, value }),
      deps.exportTranscript ?? (async () => ({ status: "exported", file: "D:\\t\\agent-implementer.log" })),
      deps.deleteOne ?? (async () => ({ status: "deleted" })),
      deps.liveness ?? (async () => ({ status: "idle", error: null })),
    );
  const make = (deps) => {
    const built = build(deps);
    return (marker, args) => built.reapMarkerAgent(marker, { quietForMs: 0, ...args });
  };

  const marker = { name: ".agent-implementer", attempt: 1, agentId: "04b20d64-1111-2222-3333-444455556666", reaped: null, file: "D:\\t\\.agent-implementer", record: { nonce: "n" } };
  const args = { dir: "D:\\run", task: "t001" };

  const order = [];
  const reaped = await make({
    exportTranscript: async () => { order.push("logs"); return { status: "exported", file: "D:\\t\\agent-implementer.log" }; },
    deleteOne: async () => { order.push("delete"); return { status: "deleted" }; },
  })(marker, args);
  eq(reaped.status, "deleted", "an idle agent is deleted");
  eq(JSON.stringify(order), JSON.stringify(["logs", "delete"]), "  its transcript exported first, because the delete is a hard one");

  // The marker's own id is CLEARED. Left in place, reserveLaunch would inspect a record the daemon
  // no longer has, read `unreadable`, and refuse the next dispatch of that generation as
  // alreadyRunning — permanently, because nothing would make that inspection readable again.
  const last = written[written.length - 1].value;
  eq(last.agentId, null, "the marker's agent id is cleared, so reserveLaunch's orphan path can re-create it");
  eq(last.reapedAgentId, "04b20d64-1111-2222-3333-444455556666", "  with the id kept legible");
  eq(last.reaped.status, "deleted", "  and the outcome recorded for the next pass to skip");
  eq(last.reaped.log, "agent-implementer.log", "  beside the transcript it saved");

  // A running agent, or one whose status cannot be read, is never touched.
  eq((await make({ liveness: async () => ({ status: "running", error: null }) })(marker, args)).reason, "alive", "a running agent is never deleted");
  eq((await make({ liveness: async () => ({ status: null, error: "INSPECT_FAILED" }) })(marker, args)).reason, "liveness_unreadable", "nor one whose status cannot be read");
  eq((await make({ liveness: async () => { throw new Error("daemon down"); } })(marker, args)).status, "skipped", "a throwing inspection is a skip, never a throw");

  // ---- D1. THE DEFECT: `idle` was the ONLY guard, and `idle` is not terminal. The transport says
  // so in as many words — an agent that starts a background command and ends its turn to wait for
  // it reports idle for the whole of that command — and this runner's own awaitCompletion requires
  // idle PLUS ten minutes of no filesystem progress before it will call a role finished. A reaper
  // weaker than the runner's own definition of done deletes agents the runner would still be
  // waiting for, and a retry issued because the last attempt TIMED OUT is exactly that case.
  let idleDeletes = 0;
  const idleWorking = await make({
    stateOf: () => "missing",
    deleteOne: async () => { idleDeletes += 1; return { status: "deleted" }; },
  })(marker, { ...args, quietForMs: 5000 });
  eq(idleWorking.status, "skipped", "an IDLE agent whose output is not sealed is not finished, and is not deleted");
  eq(idleWorking.reason, "not_finished", "  refused by name");
  eq(idleWorking.detail, "output_not_sealed", "  saying which half of the runner's own test it fails");
  eq(idleDeletes, 0, "  and no delete is attempted at all");

  eq(
    (await make({ stateOf: () => "stub" })(marker, { ...args, quietForMs: 5000 })).reason,
    "not_finished",
    "a result file written but not sealed with its .done sentinel is the stub case, and is not finished either",
  );
  eq(
    (await make({ stateOf: () => "complete" })(marker, { ...args, quietForMs: 0 })).status,
    "deleted",
    "a SEALED output is the runner's own short-circuit for done, and is enough on its own",
  );

  // The second half of awaitCompletion's settle: idle AND nothing written for the grace window.
  // Same constant, read from the transport rather than restated.
  eq(
    (await make({ stateOf: () => "missing" })(marker, { ...args, quietForMs: TRANSPORT.IDLE_GRACE_MS + 1000 })).status,
    "deleted",
    "an unsealed role IS reapable once the run has been quiet for the same grace awaitCompletion uses",
  );
  eq(
    (await make({ stateOf: () => "missing" })(marker, { ...args, quietForMs: TRANSPORT.IDLE_GRACE_MS - 1000 })).reason,
    "not_finished",
    "  and one second under that grace is not",
  );

  // The marker names its own output file, so the check reads the very file the dispatch waited on.
  const { markerOutputPath } = build({});
  eq(
    markerOutputPath("D:\\run", "t001", { name: ".agent-reviewer-2-a3" }),
    path.join("D:\\run", "tasks", "t001", "review-2-a3.md"),
    "the independent reviewer of attempt 3 is checked against review-2-a3.md",
  );
  eq(
    markerOutputPath("D:\\run", "t001", { name: ".agent-finder" }),
    path.join("D:\\run", "findings", "t001.md"),
    "and the finder against its findings file, which lives outside the task directory",
  );
  eq(markerOutputPath("D:\\run", "t001", { name: ".agent-something-else" }), null, "an unrecognised marker names no output file");
  eq(
    (await make({ stateOf: () => "complete" })({ ...marker, name: ".agent-something-else" }, { ...args, quietForMs: 0 })).detail,
    "no_output_file",
    "  so it can only ever be reaped on the quiet-run half of the test, never on a sealed file it does not have",
  );

  // Losing a transcript is unrecoverable; leaving one agent resident until the task-complete pass
  // is not. So a FAILED export blocks its own delete — while an EMPTY timeline blocks nothing.
  let deletes = 0;
  const blocked = await make({
    exportTranscript: async () => ({ status: "error", reason: "logs_failed", detail: "daemon down" }),
    deleteOne: async () => { deletes += 1; return { status: "deleted" }; },
  })(marker, args);
  eq(blocked.reason, "log_export_logs_failed", "a failed export blocks its own delete");
  eq(deletes, 0, "  and the agent stays resident until the next pass");
  eq((await make({ exportTranscript: async () => ({ status: "empty", file: null }) })(marker, args)).status, "deleted", "an empty timeline blocks nothing");
  eq((await make({ exportTranscript: async () => { throw new Error("boom"); } })(marker, args)).status, "skipped", "and a throwing export is a named skip");

  eq((await make({ deleteOne: async () => ({ status: "gone" }) })(marker, args)).status, "gone", "an agent already gone is the idempotent case, not a failure");
  eq((await make({ deleteOne: async () => ({ status: "error", reason: "delete_reported_none" }) })(marker, args)).reason, "delete_reported_none", "and a delete the transport refused to call a delete is reported by its own reason");
}

section("orchestration — a real run directory, reaped twice");
{
  const s = src("orchestration/run-role.mjs");
  const dir = path.join(os.tmpdir(), "runner-test-reaper");
  rmSync(dir, { recursive: true, force: true });
  const taskDir = path.join(dir, "tasks", "t001");
  mkdirSync(taskDir, { recursive: true });
  const id = (n) => `04b20d64-1111-2222-3333-44445555666${n}`;
  writeFileSync(path.join(taskDir, ".agent-implementer"), JSON.stringify({ nonce: "a", attempt: 1, agentId: id(1) }));
  writeFileSync(path.join(taskDir, ".agent-reviewer-1"), JSON.stringify({ nonce: "b", attempt: 1, agentId: id(2) }));
  writeFileSync(path.join(taskDir, ".agent-implementer-a2"), JSON.stringify({ nonce: "c", attempt: 2, agentId: id(3) }));
  // writeReservation renames through `<marker>.<pid>.<uuid>.tmp`, which also begins with `.agent-`.
  writeFileSync(path.join(taskDir, ".agent-reviewer-1.4242.abc.tmp"), JSON.stringify({ nonce: "d", attempt: 1, agentId: id(4) }));
  writeFileSync(path.join(taskDir, ".workspace.json"), JSON.stringify({ version: 1, workspaceId: "wks", cwd: "D:\\wt", branch: "r001-t001", agentId: id(1), agentIds: [id(1), id(3)] }));
  // Attempt 1's two roles finished: their outputs are sealed, which is the runner's own
  // short-circuit for done and the only evidence the reaper accepts on a run that is still busy.
  writeFileSync(path.join(taskDir, "result.md"), "# implemented\n");
  writeFileSync(path.join(taskDir, "result.md.done"), "");
  writeFileSync(path.join(taskDir, "review-1.md"), "# reviewed\n");
  writeFileSync(path.join(taskDir, "review-1.md.done"), "");

  const scope = [
    lift(s, "attemptSuffix"),
    lift(s, "roundSuffix"),
    lift(s, "outputPath"),
    lift(s, "workspaceSidecarPath"),
    lift(s, "atomicWriteJson"),
    lift(s, "readWorkspaceRecord"),
    lift(s, "writeWorkspaceRecord"),
    lift(s, "readReservation"),
    lift(s, "writeReservation"),
    lift(s, "agentIdOf"),
    lift(s, "recordedAgentIds"),
    s.slice(s.indexOf("const REPLACEABLE_AGENT_STATUSES"), s.indexOf("async function inspectLiveness")),
    s.slice(s.indexOf("const MARKER_ROLE_PATTERN"), s.indexOf("\n", s.indexOf("const MARKER_ROLE_PATTERN"))),
    lift(s, "markerOutputPath"),
    lift(s, "markerFinished"),
    lift(s, "readTaskMarkers"),
    lift(s, "reapCandidates"),
    lift(s, "markMarkerReaped"),
    lift(s, "reapMarkerAgent"),
    lift(s, "noteReapedAgentIds"),
    lift(s, "reapTaskAgents"),
    "return reapTaskAgents;",
  ].join("\n");
  let cliCalls = 0;
  const makeReapTaskAgents = (liveness) => new Function(
    "path", "existsSync", "mkdirSync", "readFileSync", "writeFileSync", "renameSync", "unlinkSync", "randomUUID",
    "readdirSync", "stateOf", "IDLE_GRACE_MS", "newestMtimeUnder", "inspectLiveness", "exportAgentTranscript", "deleteAgent",
    scope,
  )(
    path, existsSync, mkdirSync, readFileSync, writeFileSync,
    (from, to) => { writeFileSync(to, readFileSync(from)); rmSync(from, { force: true }); },
    (f) => rmSync(f, { force: true }),
    () => "uuid",
    readdirSync,
    // The runner's own stubMarker, bound the way the runner binds it.
    (file) => TRANSPORT.outputState(file, "<!-- orchestration role stub"),
    TRANSPORT.IDLE_GRACE_MS,
    TRANSPORT.newestMtimeUnder,
    liveness,
    async (agentId, file) => { cliCalls += 1; writeFileSync(file, "transcript\n"); return { status: "exported", file }; },
    async () => { cliCalls += 1; return { status: "deleted" }; },
  );
  const reapTaskAgents = makeReapTaskAgents(async () => ({ status: "idle", error: null }));

  const first = await reapTaskAgents({ dir, task: "t001", maxAttempt: 2, exportLogs: true });
  eq(first.deleted, 2, "a rework reaps the two attempt-1 agents");
  eq(first.considered, 3, "  from three real markers — the .tmp rename file is not one of them");
  eq(first.failed, 0, "  with nothing failed");
  eq(first.notes.length, 0, "  and a clean sweep reports counters alone");
  check(existsSync(path.join(taskDir, "agent-implementer.log")), "the transcript is saved beside the marker that names it");
  check(existsSync(path.join(taskDir, "agent-reviewer-1.log")), "  one per role and review generation");
  eq(JSON.parse(readFileSync(path.join(taskDir, ".agent-implementer"), "utf8")).agentId, null, "the reaped marker's id is cleared");
  eq(JSON.parse(readFileSync(path.join(taskDir, ".agent-implementer-a2"), "utf8")).agentId, id(3), "the live attempt's marker is untouched");
  eq(
    JSON.stringify(JSON.parse(readFileSync(path.join(taskDir, ".workspace.json"), "utf8")).reapedAgentIds),
    JSON.stringify([id(1)]),
    "the sidecar records only its OWN agents as reaped — a reviewer's id has no business there",
  );

  const spent = cliCalls;
  const second = await reapTaskAgents({ dir, task: "t001", maxAttempt: 2, exportLogs: true });
  eq(second.deleted, 0, "a second pass deletes nothing");
  eq(cliCalls, spent, "  and spends no CLI call at all — idempotence lives in the markers");
  rmSync(dir, { recursive: true, force: true });

  // ---- D1, end to end on a real directory. The rework case the old rule would have destroyed:
  // attempt 1 TIMED OUT, so its result was never sealed, and its agent reports idle because it is
  // sitting in a background command. The run is busy — the rework brief was written moments ago —
  // so the quiet half of the test cannot fire either.
  const live = path.join(os.tmpdir(), "runner-test-reaper-live");
  rmSync(live, { recursive: true, force: true });
  const liveTask = path.join(live, "tasks", "t002");
  mkdirSync(liveTask, { recursive: true });
  writeFileSync(path.join(liveTask, ".agent-implementer"), JSON.stringify({ nonce: "a", attempt: 1, agentId: id(7) }));
  writeFileSync(path.join(liveTask, "brief-a2.md"), "rework: the first attempt timed out\n");
  let liveDeletes = 0;
  const guarded = new Function(
    "path", "existsSync", "mkdirSync", "readFileSync", "writeFileSync", "renameSync", "unlinkSync", "randomUUID",
    "readdirSync", "stateOf", "IDLE_GRACE_MS", "newestMtimeUnder", "inspectLiveness", "exportAgentTranscript", "deleteAgent",
    scope,
  )(
    path, existsSync, mkdirSync, readFileSync, writeFileSync,
    (from, to) => { writeFileSync(to, readFileSync(from)); rmSync(from, { force: true }); },
    (f) => rmSync(f, { force: true }),
    () => "uuid",
    readdirSync,
    (file) => TRANSPORT.outputState(file, "<!-- orchestration role stub"),
    TRANSPORT.IDLE_GRACE_MS,
    TRANSPORT.newestMtimeUnder,
    async () => ({ status: "idle", error: null }),
    async (agentId, file) => { writeFileSync(file, "transcript\n"); return { status: "exported", file }; },
    async () => { liveDeletes += 1; return { status: "deleted" }; },
  );

  const spared = await guarded({ dir: live, task: "t002", maxAttempt: 2, exportLogs: true });
  eq(spared.deleted, 0, "a superseded attempt that never sealed its output, on a busy run, is NOT deleted");
  eq(liveDeletes, 0, "  no delete is even attempted");
  eq(spared.skipped, 1, "  it is counted as a skip");
  eq(spared.notes[0].reason, "not_finished", "  named, so a person can see what the reaper declined to touch");
  eq(
    JSON.parse(readFileSync(path.join(liveTask, ".agent-implementer"), "utf8")).agentId,
    id(7),
    "  and the marker keeps its id, so a later pass will find it again",
  );

  // The same agent, once its output is sealed: now it is finished by the runner's own definition
  // and the memory comes back. This is what makes the brake's bounded wait worth anything — a
  // re-run inside the wait reclaims an agent that finished since the last poll.
  writeFileSync(path.join(liveTask, "result.md"), "# late but complete\n");
  writeFileSync(path.join(liveTask, "result.md.done"), "");
  const reclaimed = await guarded({ dir: live, task: "t002", maxAttempt: 2, exportLogs: true });
  eq(reclaimed.deleted, 1, "the same agent is reaped on a later pass, once it sealed its output");
  eq(liveDeletes, 1, "  with exactly one delete spent");
  rmSync(live, { recursive: true, force: true });
}

section("orchestration — a reaped agent must not fence the archiving cleanup forever");
{
  const s = src("orchestration/run-role.mjs");
  const scope = [
    lift(s, "agentIdOf"),
    lift(s, "recordedAgentIds"),
    s.slice(s.indexOf("const REPLACEABLE_AGENT_STATUSES"), s.indexOf("async function inspectLiveness")),
    lift(s, "recordedAgentAlive"),
    "return recordedAgentAlive;",
  ].join("\n");
  // An id this reaper deleted inspects as unreadable, and this function correctly reads unreadable
  // as alive. Without the note, `--cleanup-task --archive` would refuse forever with `agent_alive`
  // naming an agent that no longer exists.
  const recordedAgentAlive = new Function("inspectLiveness", scope)(async () => ({ status: null, error: "INSPECT_FAILED" }));
  const record = { agentIds: ["ag-1", "ag-2"] };
  eq((await recordedAgentAlive(record)).reason, "agent_alive", "an unreadable agent still fences the cleanup");
  eq(await recordedAgentAlive({ ...record, reapedAgentIds: ["ag-1", "ag-2"] }), null, "a confirmed-reaped agent does not");
  eq(
    (await recordedAgentAlive({ ...record, reapedAgentIds: ["ag-1"] })).agentId,
    "ag-2",
    "and one whose delete failed still does, naming itself",
  );

  // The four results the orchestrator treats as proof the branch merged, and the same four the loop
  // driver audits by.
  const merged = /const MERGED_CLEANUP_RESULTS = new Set\(\[([^\]]*)\]\)/.exec(s);
  check(!!merged, "the merged-result set is a named constant");
  eq(
    merged[1].replace(/["\s]/g, ""),
    "kept,already-kept,cleaned,already-clean",
    "  exactly the four the loop driver calls merged",
  );
  const main = lift(s, "main");
  check(/MERGED_CLEANUP_RESULTS\.has\(out\.result\)/.test(main), "the task-complete reap is gated on that set");
  check(main.indexOf("await modeCleanup(o)") < main.indexOf("MERGED_CLEANUP_RESULTS"), "  and runs after the cleanup result is computed, so a reaper failure cannot alter it");
  check(!/reapTaskAgents/.test(lift(s, "modeCleanupKeep")), "neither cleanup function is touched — both are pinned and lifted by these tests");
}

// ---------------------------------------------------------------- committee: the member reaper

section("committee — which rounds are old enough to reap");
{
  const s = src("committee/spawn-round.mjs");
  const reapableRounds = new Function(`${lift(s, "reapableRounds")}; return reapableRounds;`)();
  eq(JSON.stringify(reapableRounds(6, 1)), JSON.stringify([1, 2, 3, 4]), "opening round 6 reaps rounds 1-4, keeping round 5's pair for reading");
  eq(JSON.stringify(reapableRounds(6, 0)), JSON.stringify([1, 2, 3, 4, 5]), "keepRounds 0 keeps none");
  eq(JSON.stringify(reapableRounds(2, 1)), JSON.stringify([]), "round 2 reaps nothing — round 1 is the pair being interpreted");
  eq(JSON.stringify(reapableRounds(1, 0)), JSON.stringify([]), "and round 1 has no predecessor at all");
}

section("committee — a member is reaped only once its evidence is sealed on disk");
{
  const s = src("committee/spawn-round.mjs");
  const scope = [
    lift(s, "seatKey"),
    lift(s, "reapableRounds"),
    lift(s, "reapCompletedRounds"),
    "return reapCompletedRounds;",
  ].join("\n");
  const asked = [];
  const make = (submission) =>
    new Function("SEATS", "submissionState", "reapSeat", "reapOrphans", "readReapPolicy", scope)(
      ["c1", "c2"],
      (dir, r, seat) => { asked.push(`${r}:${seat}`); return submission; },
      async ({ round, seat }) => ({ status: "deleted", transcript: "exported", key: `${round}:${seat}` }),
      async () => 0,
      () => ({ members: "sealed", keepRounds: 1, transcripts: true }),
    );

  const sealed = await make("submitted")({ dir: "D:\\j", judgement: 1, round: 4 });
  eq(Object.keys(sealed).sort().join(","), "1:c1,1:c2,2:c1,2:c2", "opening round 4 reaps rounds 1 and 2, both seats");
  const unsealed = await make("stub")({ dir: "D:\\j", judgement: 1, round: 4 });
  eq(unsealed, undefined, "a member whose evidence is not sealed is never reaped — the same predicate that lets a round open");

  const never = await new Function("SEATS", "submissionState", "reapSeat", "reapOrphans", "readReapPolicy", scope)(
    ["c1", "c2"],
    () => "submitted",
    async () => { throw new Error("members: never must reap nothing"); },
    async () => { throw new Error("members: never must reap nothing"); },
    () => ({ members: "never", keepRounds: 1, transcripts: true }),
  )({ dir: "D:\\j", judgement: 1, round: 9 });
  eq(never, undefined, 'members: "never" restores the old behaviour exactly');
}

// ---------------------------------------------------------------- D2 and D5: the committee reaper's gates and its ordering

section("D2 — no member is deleted without a submission gate and a liveness gate");
{
  const s = src("committee/spawn-round.mjs");
  const scope = [
    lift(s, "seatKey"),
    lift(s, "pinAgentId"),
    lift(s, "agentIdOf"),
    s.slice(s.indexOf("const REPLACEABLE_AGENT_STATUSES"), s.indexOf("function livenessStatus")),
    lift(s, "reapSeat"),
    "return reapSeat;",
  ].join("\n");
  const freshPin = () => ({
    agents: { "1:c1": "04b20d64-1111-2222-3333-444455556666", "1:c2": "04b20d64-1111-2222-3333-444455556667" },
    reservations: {},
    reaped: {},
    orphans: [],
  });
  const build = ({ pin, submission = "submitted", status = "idle", deleteOutcome = { status: "deleted", transcript: { status: "exported" } }, order = [] }) =>
    new Function("withPinLock", "loadOrCreatePin", "savePin", "submissionState", "inspectedAgentStatus", "reapAgent", "transcriptPath", "LAUNCH_TIMEOUT_MS", scope)(
      async (dir, judgement, work) => work(),
      () => pin,
      () => { order.push(`save:${JSON.stringify(pin.agents["1:c1"] ?? null)}`); },
      () => submission,
      async () => (status === null ? { status: null, error: "INSPECT_FAILED" } : { status, error: null }),
      async () => { order.push("delete"); return deleteOutcome; },
      () => "D:\\home\\transcripts\\repo\\judgement-001\\R1-C1.txt",
      60000,
    );
  const call = (reapSeat) => reapSeat({ dir: "D:\\j\\judgement-001", judgement: 1, round: 1, seat: "c1", transcripts: true });

  // THE DEFECT. reapJudgement deleted every id in pin.agents with no submission gate and no
  // liveness gate, and it now runs automatically after a successful --disclose-seats — while
  // disclosure accepts jNNN-error.md as terminal, which is what gets written when a member timed
  // out, produced no evidence, or blocked on a permission prompt. Those are precisely the states in
  // which a member may still be resident and executing. Both gates therefore live in reapSeat,
  // which is the one function every deleting path goes through.
  for (const [submission, label] of [["missing", "a member that never wrote evidence"], ["stub", "a member still holding the stub"]]) {
    const pin = freshPin();
    const order = [];
    const outcome = await call(build({ pin, submission, order }));
    eq(outcome.status, "skipped", `${label} is never deleted`);
    eq(outcome.reason, "not_submitted", "  refused by name");
    eq(order.includes("delete"), false, "  with no delete attempted");
    eq(pin.agents["1:c1"], "04b20d64-1111-2222-3333-444455556666", "  and its pin entry left exactly where a later pass will find it");
  }

  for (const [status, reason, label] of [
    ["running", "alive", "a member whose runtime is still running"],
    [null, "liveness_unreadable", "a member whose status cannot be read"],
  ]) {
    const pin = freshPin();
    const order = [];
    const outcome = await call(build({ pin, status, order }));
    eq(outcome.status, "skipped", `${label} is never deleted, even with its evidence sealed`);
    eq(outcome.reason, reason, "  refused by name");
    eq(order.includes("delete"), false, "  with no delete attempted");
    eq(pin.agents["1:c1"], "04b20d64-1111-2222-3333-444455556666", "  and its pin entry intact");
  }

  // The same two gates are the reason a bare `--reap`, with no round and no disclosure behind it,
  // is safe: every deleting path in this runner goes through this one function.
  const reapJudgement = lift(s, "reapJudgement");
  check(/reapSeat\(/.test(reapJudgement), "the terminal sweep deletes only through reapSeat");
  check(!/reapAgent\(/.test(reapJudgement), "  and never reaches reapAgent itself, where there would be no gate");
  check(/reapSeat\(/.test(lift(s, "reapCompletedRounds")), "so does the between-rounds sweep");
  check(/reapJudgement\(/.test(lift(s, "modeReap")), "and so does --reap");

  // A sealed, idle member is reaped, and the answer stays blinded.
  const pin = freshPin();
  const order = [];
  const reapSeat = build({ pin, order });
  const outcome = await call(reapSeat);
  eq(outcome.status, "deleted", "a sealed member whose runtime is idle is reaped");
  eq(outcome.transcript, "exported", "  with its timeline saved first");
  check(!("agentId" in outcome) && !("provider" in outcome), "  and the answer stays blinded: a status word, never an id");
  eq(pin.agents["1:c2"], "04b20d64-1111-2222-3333-444455556667", "the other seat is untouched");
  eq((await call(reapSeat)).status, "none", "a second pass finds nothing to reap and spends no CLI call");
}

section("D5 — the delete comes first, and a failed delete leaves the id where the next pass looks");
{
  const s = src("committee/spawn-round.mjs");
  const scope = [
    lift(s, "seatKey"),
    lift(s, "pinAgentId"),
    lift(s, "agentIdOf"),
    s.slice(s.indexOf("const REPLACEABLE_AGENT_STATUSES"), s.indexOf("function livenessStatus")),
    lift(s, "reapSeat"),
    "return reapSeat;",
  ].join("\n");
  const id1 = "04b20d64-1111-2222-3333-444455556666";
  const build = (pin, deleteOutcome, order) =>
    new Function("withPinLock", "loadOrCreatePin", "savePin", "submissionState", "inspectedAgentStatus", "reapAgent", "transcriptPath", "LAUNCH_TIMEOUT_MS", scope)(
      async (dir, judgement, work) => work(),
      () => pin,
      () => { order.push(`save:${JSON.stringify(pin.agents["1:c1"] ?? null)}`); },
      () => "submitted",
      async () => ({ status: "idle", error: null }),
      async () => { order.push("delete"); return deleteOutcome; },
      () => "D:\\home\\transcripts\\repo\\judgement-001\\R1-C1.txt",
      60000,
    );
  const call = (reapSeat) => reapSeat({ dir: "D:\\j\\judgement-001", judgement: 1, round: 1, seat: "c1", transcripts: true });

  // THE DEFECT. The entry used to be CLAIMED before the delete — removed from pin.agents, written
  // into pin.reaped as {status:"claimed"}, and the pin SAVED — so an error landed in pin.reaped,
  // which nothing ever reads again: both sweeps and modeArchive iterate pin.agents, from which the
  // id was already gone. Every failed delete orphaned a runtime permanently, with no pass able to
  // find it. The orchestration reaper had this right (reapMarkerAgent returns before
  // markMarkerReaped on error, leaving the marker for the next pass); this now matches it.
  for (const outcome of [
    { status: "error", reason: "delete_reported_none", transcript: { status: "exported" } },
    { status: "error", reason: "launch_timeout", transcript: { status: "exported" } },
  ]) {
    const pin = { agents: { "1:c1": id1 }, reservations: {}, reaped: {}, orphans: [] };
    const order = [];
    const result = await call(build(pin, outcome, order));
    eq(result.status, "error", `a delete that answered ${outcome.reason} is reported as an error`);
    eq(pin.agents["1:c1"], id1, "  and the id STAYS in pin.agents, which is the only list any pass reads");
    eq(pin.reaped["1:c1"].reason, outcome.reason, "  with the reason recorded beside it");
    // The next pass finds it and succeeds. This is the recovery the claim-first order destroyed.
    const retryOrder = [];
    const retried = await call(build(pin, { status: "deleted", transcript: { status: "exported" } }, retryOrder));
    eq(retried.status, "deleted", "  and a LATER pass finds it again and ends the runtime");
    eq(pin.agents["1:c1"], undefined, "  only then is the entry retired");
  }

  // Ordering, positively: the delete happens while the id is still in pin.agents.
  const pin = { agents: { "1:c1": id1 }, reservations: {}, reaped: {}, orphans: [] };
  const order = [];
  await call(build(pin, { status: "deleted", transcript: { status: "exported" } }, order));
  const deleteAt = order.indexOf("delete");
  check(deleteAt >= 0, "the delete runs");
  check(
    order.slice(0, deleteAt).every((step) => step === `save:${JSON.stringify(id1)}`),
    "every pin write before the delete still names the id — nothing is retired on speculation",
    JSON.stringify(order),
  );
  eq(order[order.length - 1], "save:null", "  and only the write AFTER a confirmed delete retires it");
  eq(pin.reaped["1:c1"].status, "deleted", "the outcome is recorded");

  // An "attempting" note is written before the delete WITHOUT touching pin.agents, so the state
  // after a crash mid-delete is diagnosable rather than mysterious.
  const noted = { agents: { "1:c1": id1 }, reservations: {}, reaped: {}, orphans: [] };
  const seen = [];
  await new Function("withPinLock", "loadOrCreatePin", "savePin", "submissionState", "inspectedAgentStatus", "reapAgent", "transcriptPath", "LAUNCH_TIMEOUT_MS", scope)(
    async (dir, judgement, work) => work(),
    () => noted,
    () => {},
    () => "submitted",
    async () => ({ status: "idle", error: null }),
    async () => {
      seen.push({ agents: { ...noted.agents }, reaped: JSON.parse(JSON.stringify(noted.reaped)) });
      return { status: "deleted", transcript: { status: "exported" } };
    },
    () => "D:\\t.txt",
    60000,
  )({ dir: "D:\\j\\judgement-001", judgement: 1, round: 1, seat: "c1", transcripts: true });
  eq(seen[0].agents["1:c1"], id1, "at the moment of the delete the id is still in pin.agents");
  eq(seen[0].reaped["1:c1"].status, "attempting", "  with an attempting note beside it, so a crash here is diagnosable");
}

section("D5 — an orphan list is drained one confirmed delete at a time, never emptied up front");
{
  const s = src("committee/spawn-round.mjs");
  const scope = [
    lift(s, "seatKey"),
    lift(s, "pinAgentId"),
    lift(s, "agentIdOf"),
    s.slice(s.indexOf("const REPLACEABLE_AGENT_STATUSES"), s.indexOf("function livenessStatus")),
    lift(s, "reapOrphans"),
    "return reapOrphans;",
  ].join("\n");
  const idA = "04b20d64-1111-2222-3333-44445555aaaa";
  const idB = "04b20d64-1111-2222-3333-44445555bbbb";
  const build = (pin, outcomes, statuses = {}) =>
    new Function("withPinLock", "loadOrCreatePin", "savePin", "inspectedAgentStatus", "reapAgent", "transcriptPath", "LAUNCH_TIMEOUT_MS", scope)(
      async (dir, judgement, work) => work(),
      () => pin,
      () => {},
      async (agentId) => ({ status: statuses[agentId] ?? "idle", error: null }),
      async (agentId) => outcomes[agentId] ?? { status: "deleted", transcript: { status: "skipped" } },
      () => "D:\\t.txt",
      60000,
    );

  // THE DEFECT, in the orphan list's shape: `latest.orphans = []` under the lock, saved, and only
  // then the deletes. An orphan whose delete failed was already off the only list that names it.
  const pin = { agents: {}, reservations: {}, reaped: {}, orphans: [{ agentId: idA, key: "1:c1", at: 1 }, { agentId: idB, key: "1:c2", at: 2 }] };
  const ended = await build(pin, { [idB]: { status: "error", reason: "delete_failed" } })({ dir: "D:\\j", judgement: 1, transcripts: false });
  eq(ended, 1, "the one delete that succeeded is counted");
  eq(pin.orphans.length, 1, "  and exactly one entry is retired");
  eq(pin.orphans[0].agentId, idB, "  the FAILED one stays on the list for the next pass");

  // The liveness gate reaches orphans too: --stop-round archives a member without ending its
  // runtime, and archived is not finished.
  const live = { agents: {}, reservations: {}, reaped: {}, orphans: [{ agentId: idA, key: "1:c1", at: 1 }] };
  eq(await build(live, {}, { [idA]: "running" })({ dir: "D:\\j", judgement: 1, transcripts: false }), 0, "a live orphan is not deleted");
  eq(live.orphans.length, 1, "  and stays on the list");
  const unreadable = { agents: {}, reservations: {}, reaped: {}, orphans: [{ agentId: idA, key: "1:c1", at: 1 }] };
  const unreadableReaper = new Function("withPinLock", "loadOrCreatePin", "savePin", "inspectedAgentStatus", "reapAgent", "transcriptPath", "LAUNCH_TIMEOUT_MS", scope)(
    async (dir, judgement, work) => work(),
    () => unreadable,
    () => {},
    async () => ({ status: null, error: "INSPECT_FAILED" }),
    async () => { throw new Error("an unreadable orphan must never reach a delete"); },
    () => "D:\\t.txt",
    60000,
  );
  eq(await unreadableReaper({ dir: "D:\\j", judgement: 1, transcripts: false }), 0, "an orphan whose status cannot be read is not deleted either");
  eq(unreadable.orphans.length, 1, "  and also stays on the list");

  // An entry with no readable id has nothing to delete and nothing to wait for, so it is retired
  // rather than left to accumulate forever.
  const junk = { agents: {}, reservations: {}, reaped: {}, orphans: [{ key: "1:c1", at: 1 }] };
  eq(await build(junk, {})({ dir: "D:\\j", judgement: 1, transcripts: false }), 0, "an orphan with no id ends nothing");
  eq(junk.orphans.length, 0, "  but is retired, so the list cannot grow without bound");
}

section("D9 — a malformed optional reap key cannot kill a pinned judgement");
{
  const s = src("committee/spawn-round.mjs");
  // THE DEFECT: readReapPolicy called fail(), which is a process.exit, and it runs on every
  // modeSpawn AND on every blocked memory-brake poll. A stray character in an OPTIONAL operations
  // knob could therefore terminate round 6 of a judgement already in flight.
  const body = lift(s, "readReapPolicy");
  check(!/fail\(/.test(body), "readReapPolicy never calls fail — it cannot exit the process");
  check(/invalid: policy\.reason/.test(body), "  it falls back to the default and names the reason instead");
  check(!/assertReapPolicy/.test(lift(s, "readSeatsConfig")), "and the seat-config gate no longer refuses the run over that key either");

  const readReapPolicy = new Function("readFileSync", "seatsConfigPath", "assertReapPolicy", "T", `${body}; return readReapPolicy;`)(
    () => JSON.stringify({ c1: {}, c2: {}, reap: { keepRounds: "two" } }),
    () => "D:\\seats.json",
    TRANSPORT.assertReapPolicy,
    TRANSPORT,
  );
  const policy = readReapPolicy();
  eq(policy.members, "sealed", "a malformed policy leaves the default standing");
  eq(policy.keepRounds, 1, "  in full");
  eq(policy.invalid, "reap_keep_rounds_invalid", "  and names itself so the spawn result can report it");
  check(/reapConfig: reapPolicy\.invalid/.test(lift(s, "modeSpawn")), "and modeSpawn reports that name rather than swallowing it");
}

section("D8 — the once-only disclosure prints before anything can lose it");
{
  const s = src("committee/spawn-round.mjs");
  const main = lift(s, "main");
  const disclose = main.slice(main.indexOf("out = modeDisclose(o)"));
  const printed = disclose.indexOf("process.stdout.write");
  const reaped = disclose.indexOf("reapJudgement(o)");
  check(printed >= 0 && reaped > printed, "the disclosure JSON is written to stdout BEFORE the terminal reap runs", `${printed} ${reaped}`);
  // Disclosure flips pin.disclosed: a kill or a timeout inside the reap loop used to destroy the
  // seat mapping permanently, and a re-run answers already_disclosed with exit 1 even though the
  // verdict file is correct.
  check(/already_disclosed/.test(s), "a re-run cannot reproduce it — disclosure is once-only");
  check(/process\.stderr\.write\(`reaped/.test(main), "the reap's own summary goes to stderr, so stdout stays exactly one JSON document");
}

section("committee — a retired id must not leave the seat wedged");
{
  const s = src("committee/spawn-round.mjs");
  // A deleted id left in pin.agents is read by guardSeat as an unreadable prior generation, and
  // that seat can never be relaunched. Retiring the entry after a CONFIRMED delete is what keeps
  // that from happening; the window is now the milliseconds between the delete and the pin write,
  // and the `attempting` note covers it.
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
  const guardSeat = new Function("path", "findAgentByLabels", "readAgentState", "inspectAgent", "savePin", "RESERVATION_TTL_MS", `${guardSource}; return guardSeat;`)(
    path,
    async () => ({ status: "none" }),
    // A deleted agent inspects as an error object, which readAgentState reports with no status.
    () => ({ status: null, error: "INSPECT_FAILED" }),
    async () => "{}",
    () => {},
    75000,
  );
  const wedged = { agents: { "1:c1": "04b20d64-1111-2222-3333-444455556666" }, reservations: {} };
  const refusal = await guardSeat({ dir: "D:\\j\\judgement-001", judgement: 1, round: 1, seat: "c1", pin: wedged });
  eq(refusal && refusal.status, "alreadyRunning", "a deleted id left in pin.agents refuses that seat forever");
  const retired = { agents: {}, reservations: {}, reaped: { "1:c1": { agentId: "04b20d64-1111-2222-3333-444455556666", status: "deleted" } } };
  eq(await guardSeat({ dir: "D:\\j\\judgement-001", judgement: 1, round: 1, seat: "c1", pin: retired }), null, "a confirmed reap retires the entry and leaves the seat relaunchable");
}

section("committee — a displaced dispatch is parked, not dropped");
{
  const s = src("committee/spawn-round.mjs");
  // --stop-round archives a member without ending its runtime; the seat is relaunched and this
  // assignment is the last moment anything in the system knows the old id.
  const body = lift(s, "recordAgent");
  check(/latest\.orphans\.push\(\{ agentId: displaced, key, at: Date\.now\(\) \}\)/.test(body), "recordAgent parks the id it is about to overwrite");
  check(body.indexOf("orphans.push") < body.indexOf("latest.agents[key] = agentId"), "  before overwriting it, which is the only moment it is still known");
  check(/reapOrphans\(/.test(lift(s, "reapCompletedRounds")), "and the reaper drains that list on every pass");
  check(/reapOrphans\(/.test(lift(s, "reapJudgement")), "  including the terminal one");
}

section("committee — transcripts go beside the pin, never inside the judgement directory");
{
  const s = src("committee/spawn-round.mjs");
  const transcriptPath = new Function("path", "committeeHome", `${lift(s, "transcriptPath")}; return transcriptPath;`)(
    path,
    () => path.join("D:\\home", ".committee"),
  );
  const file = transcriptPath(path.join("D:\\docs", "Committee", "MyRepo", "judgement-001"), 1, 2, "c1");
  check(file.startsWith(path.join("D:\\home", ".committee", "transcripts", "MyRepo")), "a member's transcript lives beside the pin", file);
  check(!file.startsWith("D:\\docs"), "  and never inside the judgement directory the Arbiter reads", file);
  check(/R2-C1\.txt$/.test(file), "  named for the round and seat it came from");
  // A runtime transcript names its provider in tool namespaces, banners and voice. Written into the
  // judgement directory it would defeat the blinding the labels, the titles and modeDisclose keep.
  check(!/reapAgent|transcriptPath|reaped/.test(lift(s, "memberPrompt")), "no part of the reaper reaches the member prompt");
}


// ---------------------------------------------------------------- D7: the brake's wait and the reservation window

// THE DEFECT. reserveLaunch treats a reservation that carries no agent id as merely "launching" for
// sixty seconds; past that age a second runner unlinks it and takes the generation. The memory
// brake's wait is bounded at six polls of twenty seconds — up to a hundred — and nothing
// re-validated the reservation afterwards, so an overlapping dispatch of the same task, role and
// attempt could sweep the claim out from under a runner that then launched anyway: two agents on
// one role, one of them referenced by nothing and therefore unfindable and unreapable. The
// committee got the equivalent protection at exactly this point (restampReservation, which throws
// when its nonce is gone); orchestration did not.
section("D7 — a wait for memory cannot cost a runner its launch reservation");
{
  const s = src("orchestration/run-role.mjs");
  const dir = path.join(os.tmpdir(), "runner-test-reservation-window");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, ".agent-implementer");

  const scope = [
    lift(s, "readReservation"),
    lift(s, "writeReservation"),
    lift(s, "restampReservation"),
    "return { restampReservation, readReservation, writeReservation };",
  ].join("\n");
  const { restampReservation, readReservation } = new Function(
    "existsSync", "readFileSync", "writeFileSync", "renameSync", "unlinkSync", "randomUUID",
    scope,
  )(
    existsSync,
    readFileSync,
    writeFileSync,
    (from, to) => { writeFileSync(to, readFileSync(from)); rmSync(from, { force: true }); },
    (f) => rmSync(f, { force: true }),
    () => "uuid",
  );

  // A hundred seconds of waiting takes a reservation past the sixty-second window in which
  // reserveLaunch calls it "launching". Re-stamping is what keeps it inside.
  const stale = Date.now() - 95000;
  writeFileSync(file, JSON.stringify({ version: 1, role: "implementer", task: "t001", attempt: 2, nonce: "mine", agentId: null, createdAt: stale }) + "\n");
  check(Date.now() - readReservation(file).createdAt >= 60000, "before the re-stamp the reservation is older than the window reserveLaunch sweeps at");
  eq(restampReservation(file, "mine"), true, "its owner can re-stamp it");
  check(Date.now() - readReservation(file).createdAt < 60000, "  and it is inside the window again, so no second runner will sweep it");
  eq(readReservation(file).nonce, "mine", "  with the claim itself unchanged");

  // The half that decides: a reservation that has ALREADY been taken over answers false. Launching
  // on it is what produces the second agent nothing references.
  writeFileSync(file, JSON.stringify({ version: 1, role: "implementer", task: "t001", attempt: 2, nonce: "theirs", agentId: null, createdAt: Date.now() }) + "\n");
  eq(restampReservation(file, "mine"), false, "a reservation another runner has taken over is not ours to renew");
  eq(readReservation(file).nonce, "theirs", "  and re-stamping does not steal it back");
  rmSync(file, { force: true });
  eq(restampReservation(file, "mine"), false, "a reservation that was swept away entirely answers the same");
  writeFileSync(file, "{ not json");
  eq(restampReservation(file, "mine"), false, "so does an unreadable one");
  rmSync(dir, { recursive: true, force: true });

  // Wired in at both points the wait touches: once per blocked poll, so the claim never goes stale
  // while we are deliberately waiting, and once after, so nothing launches on a claim it has lost.
  const modeRun = lift(s, "modeRun");
  const brake = modeRun.indexOf("awaitMemoryHeadroom(");
  const inBlocked = modeRun.indexOf("restampReservation(agentFile, reservationNonce);");
  const after = modeRun.indexOf("if (!restampReservation(agentFile, reservationNonce))");
  const launch = modeRun.indexOf("performRoleLaunch(");
  check(inBlocked > brake && inBlocked < after, "the reservation is re-stamped on every blocked poll of the brake", `${brake} ${inBlocked} ${after}`);
  check(after > brake && after < launch, "  and re-validated after the wait, before anything is created", `${brake} ${after} ${launch}`);
  check(/reason: "reservation_lost"/.test(modeRun), "a lost reservation is a named failure");
  check(/no agent was created/.test(modeRun), "  that states no agent was created, so nothing treats it as a runaway");

  // The refusal block itself, executed: it must RETURN the named failure rather than fall through
  // to the launch. A structural regex cannot tell those two apart.
  const lostBlock = liftBlock(modeRun, /if \(!restampReservation\(agentFile, reservationNonce\)\) \{/g);
  const lost = new Function(
    "restampReservation", "agentFile", "reservationNonce", "withReworkWarning", "o", "out", "provider", "headroom",
    `${lostBlock}; return "fell_through";`,
  )(
    () => false,
    path.join("D:\\run", "tasks", "t001", ".agent-implementer"),
    "mine",
    (r) => r,
    { role: "implementer", task: "t001" },
    path.join("D:\\run", "tasks", "t001", "result-a2.md"),
    "claude",
    { waitedMs: 100000 },
  );
  check(lost !== "fell_through", "a runner whose reservation was taken over does NOT fall through to the launch");
  eq(lost.result, "failure", "  it fails");
  eq(lost.reason, "reservation_lost", "  by name");
  check(/100000 ms/.test(lost.detail), "  saying how long the wait was that cost it the claim", lost.detail);
}

console.log(`\n${failures === 0 ? `all ${checks} runner checks passed` : `${failures} of ${checks} check(s) failed`}`);
process.exit(failures === 0 ? 0 : 1);
