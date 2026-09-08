#!/usr/bin/env node
// Install (or re-sync) the machinery onto this machine, following DEPLOY.md exactly.
//
//   node machinery/install.mjs [--check] [--home <dir>] [--with-configs <dir>] [--force-configs]
//
// What it does, in DEPLOY.md's order: the shared library first (every runner destructures from it
// at module load, so a stale transport dies as `assertFastMode is not a function`), then every skill
// under machinery/skills to ALL THREE mirrors (~/.claude, ~/.codex, ~/.agents — a mirror left stale
// silently runs an old driver, because the plugin resolves loop-run.mjs by first hit), then the
// tests. Every copy is md5-verified against the repo. Configs are the one row it never overwrites:
// ~/.committee/{seats,roles,loop}.json are the operator's live settings and diverge from the tracked
// copies on purpose; they are seeded only when absent (a fresh machine), file by file.
//
//   --check           report what would change; write nothing.
//   --home <dir>      install under <dir> instead of the user's home (for tests and dry installs).
//   --with-configs D  seed configs from directory D (an export of another machine's ~/.committee)
//                     instead of the tracked copies — still only where a file is absent.
//   --force-configs   with --with-configs: overwrite existing configs. Never the default.
//   --export-configs  copy this machine's live ~/.committee/{seats,roles,loop}.json into the
//                     tracked operator folder (machinery/committee/config/operator) so they can be
//                     committed and pushed. Deploys nothing.
//   --sync-configs    after the normal deploy, replace the live configs with the operator folder's,
//                     backing the old ones up to ~/.committee/config-backup/<timestamp>/. This is
//                     the "git pull, then sync" step; it is explicit because it changes which
//                     account bills and which model judges.
//
// It does not touch Paseo: registering the plugin and reloading are printed as next steps, because
// the plugin runs straight out of this repository and the operator decides when the daemon is idle.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MACHINERY = path.join(REPO, "machinery");

const args = process.argv.slice(2);
const has = (flag) => args.includes(flag);
const valueOf = (flag) => {
  const i = args.indexOf(flag);
  return i === -1 ? null : args[i + 1] ?? null;
};
const CHECK = has("--check");
const HOME = valueOf("--home") ? path.resolve(valueOf("--home")) : homedir();
// The operator folder is the one tracked place that holds REAL settings rather than defaults. It
// moves only through the two explicit switches below — never through a plain install — because a
// seats/roles change decides which account is billed and which model judges, and the live file on
// a machine is the operator's word until they say otherwise.
const OPERATOR = path.join(MACHINERY, "committee", "config", "operator");
const EXPORT = has("--export-configs");
const SYNC = has("--sync-configs");
let CONFIG_SOURCE = valueOf("--with-configs") ? path.resolve(valueOf("--with-configs")) : path.join(MACHINERY, "committee", "config");
let FORCE_CONFIGS = has("--force-configs");
if (FORCE_CONFIGS && !valueOf("--with-configs")) {
  console.error("--force-configs only makes sense with --with-configs <dir>: the tracked copies must never overwrite live settings.");
  process.exit(2);
}
if (SYNC) {
  if (valueOf("--with-configs")) {
    console.error("--sync-configs and --with-configs both name a config source; pass one.");
    process.exit(2);
  }
  CONFIG_SOURCE = OPERATOR;
  FORCE_CONFIGS = true;
}
const LIVE_CONFIGS = ["seats.json", "roles.json", "loop.json"];
if (SYNC && !LIVE_CONFIGS.some((name) => existsSync(path.join(OPERATOR, name)))) {
  // Refuse before deploying anything: a sync that finds nothing to sync must not look like success.
  console.error(`--sync-configs: ${OPERATOR} holds no seats/roles/loop.json.`);
  console.error("  Run --export-configs on the machine whose settings you want, commit and push there, git pull here, then retry.");
  process.exit(2);
}

const md5 = (file) => createHash("md5").update(readFileSync(file)).digest("hex");

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

const tally = { copied: 0, same: 0, kept: 0, seeded: 0, wouldChange: 0, mismatch: 0 };

// Copy one file and verify it, or in --check mode report whether it differs.
function place(src, dst, label) {
  const same = existsSync(dst) && md5(dst) === md5(src);
  if (same) {
    tally.same += 1;
    return;
  }
  if (CHECK) {
    tally.wouldChange += 1;
    console.log(`  would ${existsSync(dst) ? "update" : "create"}  ${label}`);
    return;
  }
  mkdirSync(path.dirname(dst), { recursive: true });
  writeFileSync(dst, readFileSync(src));
  if (md5(dst) !== md5(src)) {
    tally.mismatch += 1;
    console.error(`  MISMATCH after copy: ${label}`);
    return;
  }
  tally.copied += 1;
  console.log(`  → ${label}`);
}

// --export-configs: live → operator folder, then stop. Nothing is deployed on this path.
if (EXPORT) {
  console.log(`export ${path.join(HOME, ".committee")} → ${OPERATOR}${CHECK ? "   (check only)" : ""}`);
  let exported = 0;
  for (const name of LIVE_CONFIGS) {
    const src = path.join(HOME, ".committee", name);
    const dst = path.join(OPERATOR, name);
    if (!existsSync(src)) {
      console.log(`  absent   ${name}  (this machine has no live copy; nothing exported)`);
      continue;
    }
    if (existsSync(dst) && md5(dst) === md5(src)) {
      console.log(`  same     ${name}`);
      continue;
    }
    exported += 1;
    if (CHECK) {
      console.log(`  would ${existsSync(dst) ? "update" : "create"}  operator/${name}`);
      continue;
    }
    mkdirSync(OPERATOR, { recursive: true });
    writeFileSync(dst, readFileSync(src));
    console.log(`  → operator/${name}`);
  }
  if (!exported) console.log("\nnothing to export: the operator folder already matches this machine.");
  else if (CHECK) console.log(`\n${exported} file(s) would be exported.`);
  else console.log(`\n${exported} file(s) exported. Review with git diff, then commit and push.`);
  process.exit(0);
}

console.log(`repo   ${REPO}`);
console.log(`home   ${HOME}${CHECK ? "   (check only — nothing is written)" : ""}`);
console.log();

// 1. Library — before the skill mirrors, always.
console.log("1) library → .committee/lib");
for (const file of walk(path.join(MACHINERY, "committee", "lib"))) {
  const rel = path.relative(path.join(MACHINERY, "committee", "lib"), file);
  place(file, path.join(HOME, ".committee", "lib", rel), `.committee/lib/${rel}`);
}

// 2. Skills — every skill directory, to all three mirrors, plus any extra provider home.
//
// The three fixed mirrors predate Paseo's `extends` profiles. A profile like `codex-sub` is a
// second Codex login with its own CODEX_HOME, and Codex reads its skills from <CODEX_HOME>/skills —
// not from ~/.codex. On a machine where the committee seats or the orchestration roles run on such
// a profile (which is exactly what providerFamily exists to reason about), a deploy that skipped it
// left those slots following the previous release's SKILL.md while every other mirror moved on:
// the silent-stale-driver failure this list was written to prevent, one directory over.
//
// The homes are read from Paseo's own config rather than hardcoded, so the set is whatever this
// machine actually declares, and only ones that already exist are added — this never creates a
// mirror for a profile the operator has not set up.
function extraProviderMirrors() {
  const paseoHome = process.env.PASEO_HOME || path.join(HOME, ".paseo");
  let providers;
  try {
    providers = JSON.parse(readFileSync(path.join(paseoHome, "config.json"), "utf8"))?.agents?.providers;
  } catch {
    return [];
  }
  if (!providers || typeof providers !== "object") return [];
  const out = [];
  for (const entry of Object.values(providers)) {
    const home = entry && typeof entry === "object" && entry.env && entry.env.CODEX_HOME;
    if (typeof home !== "string" || !home.trim()) continue;
    const rel = path.relative(HOME, path.resolve(home.trim()));
    // Only a directory that sits directly under HOME can be expressed as a mirror name, and only
    // an existing one is synced: a declared-but-absent home is a profile that was never installed.
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
    if (!existsSync(path.join(HOME, rel))) continue;
    if (!out.includes(rel)) out.push(rel);
  }
  return out;
}

const MIRRORS = [".claude", ".codex", ".agents", ...extraProviderMirrors().filter((m) => ![".claude", ".codex", ".agents"].includes(m))];
console.log("2) skills → " + MIRRORS.map((m) => `${m}/skills`).join(", "));
const skillsRoot = path.join(MACHINERY, "skills");
for (const skill of readdirSync(skillsRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)) {
  for (const file of walk(path.join(skillsRoot, skill))) {
    const rel = path.relative(skillsRoot, file);
    for (const mirror of MIRRORS) {
      place(file, path.join(HOME, mirror, "skills", rel), `${mirror}/skills/${rel.split(path.sep).join("/")}`);
    }
  }
}

// 3. Tests — after the skills (new tests lift functions out of new runners; run against an old
//    runner they crash rather than fail).
console.log("3) tests → .committee/tests");
for (const file of walk(path.join(MACHINERY, "committee", "tests"))) {
  const rel = path.relative(path.join(MACHINERY, "committee", "tests"), file);
  place(file, path.join(HOME, ".committee", "tests", rel), `.committee/tests/${rel.split(path.sep).join("/")}`);
}

// 4. Configs — seeded only where absent. Existing files are the operator's and are kept as they are.
// One run, one backup directory: a sync replaces the settings as a set, so the previous set has to
// be restorable as a set. Stamped once here rather than once per file, which scattered a single
// sync across a directory per file and made "put yesterday back" a hunt through near-identical
// timestamps.
const BACKUP_DIR = path.join(HOME, ".committee", "config-backup", new Date().toISOString().replace(/[:.]/g, "-"));

console.log(`4) configs ← ${CONFIG_SOURCE}${FORCE_CONFIGS ? "   (--force-configs: existing files WILL be overwritten)" : "   (existing files are kept)"}`);
if (!existsSync(CONFIG_SOURCE)) {
  console.error(`  config source does not exist: ${CONFIG_SOURCE}`);
  process.exit(2);
}
for (const name of readdirSync(CONFIG_SOURCE).filter((n) => /^(seats|roles|loop)(\.[a-z]+)?\.json$/.test(n))) {
  const src = path.join(CONFIG_SOURCE, name);
  const dst = path.join(HOME, ".committee", name);
  const isLive = /^(seats|roles|loop)\.json$/.test(name);
  if (existsSync(dst) && isLive && !FORCE_CONFIGS) {
    tally.kept += 1;
    console.log(`  kept     .committee/${name}  (operator's live settings; use --with-configs <dir> --force-configs to replace)`);
    continue;
  }
  if (existsSync(dst) && md5(dst) === md5(src)) {
    tally.same += 1;
    continue;
  }
  if (!CHECK) {
    mkdirSync(path.dirname(dst), { recursive: true });
    // Overwriting a live config is the one irreversible thing this script does, so the previous
    // file is kept where the operator can find it by time, not lost under the new one.
    const existed = existsSync(dst);
    if (existed && isLive) {
      mkdirSync(BACKUP_DIR, { recursive: true });
      writeFileSync(path.join(BACKUP_DIR, name), readFileSync(dst));
      console.log(`  backup   .committee/config-backup/${path.basename(BACKUP_DIR)}/${name}`);
    }
    writeFileSync(dst, readFileSync(src));
    tally.seeded += 1;
    console.log(`  ${existed && isLive ? "replaced" : "seeded  "} .committee/${name}`);
  } else if (!existsSync(dst) || FORCE_CONFIGS) {
    tally.wouldChange += 1;
    console.log(`  would seed .committee/${name}`);
  }
}

console.log();
console.log(
  CHECK
    ? `check: ${tally.wouldChange} file(s) would change, ${tally.same} already identical, ${tally.kept} config(s) kept`
    : `done: ${tally.copied} copied, ${tally.same} already identical, ${tally.seeded} config(s) seeded, ${tally.kept} kept, ${tally.mismatch} mismatch(es)`,
);
if (tally.mismatch) process.exit(1);

if (!CHECK) {
  const pluginDir = path.join(REPO, "committee-plugin");
  console.log(`
next steps (not done by this script — they touch Paseo):
  a) cd "${pluginDir}" && npm install && npm run typecheck
  b) in ~/.paseo/config.json set "pluginsEnabled": true and add
       "plugins": { "committee-plugin": { "source": "directory", "path": ${JSON.stringify(pluginDir)}, "enabled": true } }
     then: paseo reload --json   and   paseo plugin ls   (must say running)
  c) gate:  node "${path.join(HOME, ".committee", "tests", "run-all.mjs")}"   (plugin suite SKIPs in this layout — expected)
  d) one throwaway launch through the bridge to prove the installed Paseo version (see DEPLOY.md).
  Never run "paseo daemon restart" from inside an agent; from your own shell it is fine.`);
}
