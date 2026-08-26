// Exercises the loop driver's escalation brake against real files, by importing the driver's own
// source rather than a copy of the logic.
import { readFileSync, existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { TEST_ROOTS } from "./test-roots.mjs";

const SRC = TEST_ROOTS.driver;
const src = readFileSync(SRC, "utf8");

function extract(name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`not found: ${name}`);
  // Walk braces from the first `{` after the signature.
  const open = src.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced: ${name}`);
}

const escalationQuestion = new Function(
  "existsSync", "readdirSync", "readFileSync", "path",
  // renderQuestionShellSafe comes with it: escalationQuestion renders the question's percent signs
  // before capping it, so lifting one without the other tests something the driver does not do.
  `${extract("renderQuestionShellSafe")}; ${extract("escalationQuestion")}; return escalationQuestion;`,
)(existsSync, readdirSync, readFileSync, path);

const alreadyAsked = new Function(
  `${src.slice(src.indexOf("const QUESTION_STOPWORDS"), src.indexOf("// ---------------------------------------------------------------- log"))}; return alreadyAsked;`,
)();

const dir = process.argv[2];
const q = escalationQuestion(dir);
console.log("extracted question:", q ? `${q.slice(0, 120)}…` : "(none)");
console.log();

const cases = [
  ["fresh chain (no prior questions)", [], false, "a new question must open a judgement"],
  [
    "same question, reworded",
    ["Should mean and max throw a RangeError on empty input, or return null, since no caller inspects the return value today?"],
    true,
    "the brake must fire",
  ],
  ["unrelated question", ["Should the build target ES2020 or ES2022?"], false, "an unrelated question must pass"],
];

let failures = 0;
for (const [label, asked, want, why] of cases) {
  const got = alreadyAsked(q, asked);
  const ok = got === want;
  if (!ok) failures++;
  console.log(`${ok ? "OK  " : "FAIL"}  ${label.padEnd(34)} → ${got}   (${why})`);
}


const more = [
  ["verbose restatement",
   ["Should mean and max throw on empty input or return null? No caller inspects the return value."],
   true, "extra context must not defeat the brake"],
  ["same topic, opposite framing",
   ["For empty arrays, is returning null preferable to throwing a RangeError from mean and max?"],
   true, "wording flipped, same question"],
  ["adjacent but different question",
   ["Should mean and max validate that every element of the array is a finite number?"],
   false, "same functions, different decision"],
];
for (const [label, asked, want, why] of more) {
  const got = alreadyAsked(q, asked);
  const ok = got === want;
  if (!ok) failures++;
  console.log(`${ok ? "OK  " : "FAIL"}  ${label.padEnd(34)} → ${got}   (${why})`);
}

const outcome = readFileSync(path.join(dir, "outcome.md"), "utf8");
const m = /^status:\s*([a-z-]+)/im.exec(outcome);
const statusOk = m && m[1] === "escalated";
if (!statusOk) failures++;
console.log(`${statusOk ? "OK  " : "FAIL"}  outcome status parsed              → ${m ? m[1] : "unparsed"}`);

console.log();
console.log(failures === 0 ? "all brake checks passed" : `${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
