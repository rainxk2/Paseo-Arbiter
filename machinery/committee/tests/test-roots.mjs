// Resolve the code and state roots used by the test suites.
//
// A deployed copy lives at ~/.committee/tests, while this repository keeps the same tests under
// machinery/committee/tests. The repository layout is therefore the default whenever its sibling
// source roots are present; a deployed copy falls back to the live homes. COMMITTEE_HOME keeps the
// runtime's existing override semantics, and COMMITTEE_SKILLS lets a caller override the provider
// skill root independently when both roots need to be pointed at deployed or temporary copies.

import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const TESTS = path.dirname(fileURLToPath(import.meta.url));
const REPO_COMMITTEE_HOME = path.resolve(TESTS, "..");
const REPO_SKILLS = path.resolve(TESTS, "../../skills");
const REPO_MARKER = path.resolve(TESTS, "../../..", "DEPLOY.md");
const LIVE_COMMITTEE_HOME = path.join(os.homedir(), ".committee");
const LIVE_SKILLS = path.join(os.homedir(), ".claude", "skills");

const REPO_SOURCES = [
  path.join(REPO_COMMITTEE_HOME, "lib", "paseo-transport.mjs"),
  path.join(REPO_SKILLS, "committee", "spawn-round.mjs"),
  path.join(REPO_SKILLS, "orchestration", "run-role.mjs"),
  path.join(REPO_SKILLS, "arbiter-loop", "loop-run.mjs"),
];
const HAS_REPO_SOURCES = REPO_SOURCES.every((p) => existsSync(p));
const IS_REPOSITORY_LAYOUT = existsSync(REPO_MARKER);

if (IS_REPOSITORY_LAYOUT && !HAS_REPO_SOURCES) {
  const missing = REPO_SOURCES.filter((p) => !existsSync(p));
  throw new Error(
    `Repository test layout is missing expected machinery source(s):\n${missing.map((p) => `  ${p}`).join("\n")}`,
  );
}

const requestedCommitteeHome = process.env.COMMITTEE_HOME;
const requestedSkills = process.env.COMMITTEE_SKILLS;
const committeeHome = requestedCommitteeHome || (HAS_REPO_SOURCES ? REPO_COMMITTEE_HOME : LIVE_COMMITTEE_HOME);
const skills = requestedSkills || (HAS_REPO_SOURCES ? REPO_SKILLS : LIVE_SKILLS);

// Production modules read COMMITTEE_HOME themselves. Set the repository default before any test
// imports them, so their runtime state (notably spawn-marks) follows the same safe root. The
// aggregate runner passes this resulting value explicitly to its children as well.
if (!process.env.COMMITTEE_HOME) process.env.COMMITTEE_HOME = committeeHome;

// The memory brake defaults to reading the host's real free memory, which would make every suite's
// result depend on what else happens to be running on the machine — a flaky suite is worse than no
// guard. Off by default here: the transport suite tests the brake with injected readings, and the
// runner suites prove the refusal is plumbed through with COMMITTEE_MEMORY_BRAKE=refuse, so nothing
// is left untested by turning it off.
if (!process.env.COMMITTEE_MEMORY_BRAKE) process.env.COMMITTEE_MEMORY_BRAKE = "off";

export const TEST_ROOTS = Object.freeze({
  tests: TESTS,
  committeeHome,
  skills,
  transport: path.join(committeeHome, "lib", "paseo-transport.mjs"),
  committeeRunner: path.join(skills, "committee", "spawn-round.mjs"),
  orchestrationRunner: path.join(skills, "orchestration", "run-role.mjs"),
  driver: path.join(skills, "arbiter-loop", "loop-run.mjs"),
});

export { IS_REPOSITORY_LAYOUT, REPO_MARKER, pathToFileURL };
