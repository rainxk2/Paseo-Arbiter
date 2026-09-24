#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { IS_REPOSITORY_LAYOUT } from "./test-roots.mjs";

if (!IS_REPOSITORY_LAYOUT) {
  console.log("SKIP modular installer test outside the source repository");
  process.exit(0);
}

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const installer = path.join(repo, "machinery", "install.mjs");
const { selectedModules, buildSettings, apiProfile, ensureApiHomeConfig, paseoPluginSupported, probeApiModel, verifyApiModels, runCodex } = await import(pathToFileURL(path.join(repo, "machinery", "setup.mjs")).href);
const home = mkdtempSync(path.join(tmpdir(), "arbiter-install-"));
const ponytailSkills = ["ponytail", "ponytail-review", "ponytail-audit", "ponytail-debt", "ponytail-gain", "ponytail-help"];
const skill = (name) => path.join(home, ".codex", "skills", name, "SKILL.md");
const assertSkillMirrors = (targetHome, names, mirrors, installed) => {
  for (const name of names) {
    const source = path.join(repo, "machinery", "skills", name, "SKILL.md");
    for (const mirror of mirrors) {
      const destination = path.join(targetHome, mirror, "skills", name, "SKILL.md");
      assert.equal(existsSync(destination), installed, `${mirror}/skills/${name} installed=${installed}`);
      if (installed) assert.deepEqual(readFileSync(destination), readFileSync(source));
    }
  }
};
const runAt = (targetHome, ...args) => spawnSync(process.execPath, [installer, "--home", targetHome, ...args], {
  cwd: repo,
  encoding: "utf8",
  env: { ...process.env, PASEO_HOME: path.join(targetHome, ".paseo") },
  timeout: 60_000,
});
const run = (...args) => runAt(home, ...args);

try {
  const locked = JSON.parse(readFileSync(path.join(repo, "skills-lock.json"), "utf8")).skills;
  const ponytailLicense = readFileSync(path.join(repo, "machinery", "skills", "ponytail", "LICENSE"));
  for (const name of ["grill-me", "grilling", "i-have-adhd", ...ponytailSkills]) {
    const file = path.join(repo, "machinery", "skills", name, "SKILL.md");
    // Git may check out CRLF on Windows; the lock records normalized LF content.
    assert.equal(createHash("sha256").update(readFileSync(file, "utf8").replace(/\r\n/g, "\n")).digest("hex"),
      locked[name].computedHash);
    const license = path.join(repo, "machinery", "skills", name, "LICENSE");
    assert.ok(existsSync(license));
    if (ponytailSkills.includes(name)) {
      assert.equal(locked[name].source, locked.ponytail.source);
      assert.equal(locked[name].sourceType, "github");
      assert.equal(locked[name].skillPath, `skills/${name}/SKILL.md`);
      assert.deepEqual(readFileSync(license), ponytailLicense);
    }
  }
  assert.match(locked["ponytail-help"].upstreamHash, /^[a-f0-9]{64}$/);
  assert.notEqual(locked["ponytail-help"].upstreamHash, locked["ponytail-help"].computedHash);
  assert.match(locked["ponytail-help"].localAdaptation, /Skills-only Arbiter install/);
  const primary = { provider: "codex", model: "gpt-6-sol", thinking: "high", mode: "full-access" };
  const independent = { ...primary };
  const modules = selectedModules("loop");
  assert.deepEqual([...modules].sort(), ["committee", "loop", "orchestration"]);
  assert.equal(paseoPluginSupported("0.6.1"), false);
  assert.equal(paseoPluginSupported("0.8.9"), false);
  assert.equal(paseoPluginSupported("0.9.0"), false);
  assert.equal(paseoPluginSupported("0.9.1"), true);
  assert.equal(paseoPluginSupported("v0.9.2"), true);
  assert.equal(paseoPluginSupported("0.9.1+desktop"), true);
  assert.equal(paseoPluginSupported("1.0.0"), true);
  assert.equal(paseoPluginSupported("0.9.1-beta.1"), false);
  assert.equal(paseoPluginSupported("bad-version"), false);
  const remoteTarget = spawnSync(process.execPath, [path.join(repo, "machinery", "setup.mjs"), "--check", "--lang", "en"], {
    cwd: repo,
    encoding: "utf8",
    env: { ...process.env, PASEO_HOST: "ssh://another-machine" },
  });
  assert.equal(remoteTarget.status, 1);
  assert.match(remoteTarget.stderr, /Unset PASEO_HOST/);
  const docs = buildSettings(primary, independent, modules, {
    seats: { maxRounds: 5, c1: { fast: true } },
    roles: { reap: false, reviewer: { fast: true, independentFast: true } },
  });
  assert.equal(docs.seats.maxRounds, 5);
  assert.equal(docs.seats.c1.model, "gpt-6-sol");
  assert.equal(docs.seats.c2.provider, "codex");
  assert.equal(docs.seats.c2.model, docs.seats.c1.model);
  assert.equal(docs.roles.reap, false);
  assert.equal(docs.roles.reviewer.independentProvider, "codex");
  assert.equal(docs.roles.reviewer.independentModel, docs.roles.reviewer.model);
  assert.equal("fast" in docs.seats.c1, false);
  assert.equal("independentFast" in docs.roles.reviewer, false);
  assert.equal(docs.loop.orchestrator.provider, "codex");
  const noThinking = buildSettings({ ...primary, thinking: "" }, { ...independent, thinking: "" },
    selectedModules("orchestration"), { roles: { reviewer: { thinking: "high", independentThinking: "max" } } });
  assert.equal("thinking" in noThinking.roles.reviewer, false);
  assert.equal("independentThinking" in noThinking.roles.reviewer, false);
  const api = apiProfile("C:/Users/Ada/.codex-api", [{
    id: "gpt-5.6-luna", label: "GPT-5.6-Luna", defaultThinkingOptionId: "high",
    thinkingOptions: [{ id: "high", label: "High" }, { id: "max", label: "Maximum" }],
  }]);
  assert.deepEqual(api.models.map((m) => m.id), ["gpt-5.6-luna"]);
  assert.equal(api.models[0].thinkingOptions[0].isDefault, true);
  assert.equal(api.env.CODEX_HOME, "C:/Users/Ada/.codex-api");
  let request;
  assert.equal(await probeApiModel("dummy-key", "gpt-6-luna", async (url, options) => {
    request = { url, options };
    return { ok: true, status: 200, json: async () => ({ object: "response", status: "completed" }) };
  }), true);
  assert.equal(request.url, "https://api.openai.com/v1/responses");
  assert.equal(request.options.headers.Authorization, "Bearer dummy-key");
  assert.deepEqual(JSON.parse(request.options.body).reasoning, { effort: "none" });
  assert.equal(JSON.parse(request.options.body).store, false);
  assert.equal(await probeApiModel("dummy-key", "gpt-5.6-luna", async () => ({ ok: false, status: 403 })), false);
  await assert.rejects(probeApiModel("dummy-key", "gpt-6-luna", async () => ({ ok: false, status: 429 })),
    /HTTP 429; no model list was changed/);
  const offered = [{ id: "gpt-5.6-luna" }, { id: "gpt-6-luna" }];
  const both = await verifyApiModels("dummy-key", offered, [], [], async () => true);
  assert.deepEqual(both, [{ id: "gpt-5.6-luna", works: true }, { id: "gpt-6-luna", works: true }]);
  const onlyOld = await verifyApiModels("dummy-key", offered, [], [], async (_key, id) => id === "gpt-5.6-luna");
  assert.deepEqual(onlyOld.filter((item) => item.works).map((item) => item.id), ["gpt-5.6-luna"]);
  const keepsDefault = await verifyApiModels("dummy-key", offered, [{ id: "gpt-6-luna", isDefault: true }], [], async () => true);
  assert.equal(keepsDefault[0].id, "gpt-6-luna");
  const apiConfigHome = path.join(home, "api-config-home");
  mkdirSync(apiConfigHome);
  writeFileSync(path.join(apiConfigHome, "config.toml"), '\uFEFFmodel = "gpt-5.6-luna"\n');
  ensureApiHomeConfig(apiConfigHome);
  const apiConfig = readFileSync(path.join(apiConfigHome, "config.toml"), "utf8");
  assert.ok(apiConfig.startsWith('\uFEFFcli_auth_credentials_store = "file"'));
  assert.match(apiConfig, /forced_login_method = "api"/);
  assert.match(apiConfig, /model = "gpt-5.6-luna"/);
  assert.ok(readdirSync(apiConfigHome).some((name) => name.startsWith("config.toml.bak-setup-")));

  const fakeBin = path.join(home, "fake-bin");
  mkdirSync(fakeBin);
  const fakeJs = path.join(fakeBin, "fake-codex.mjs");
  writeFileSync(fakeJs, `import fs from "node:fs"; let key = ""; for await (const data of process.stdin) key += data; fs.writeFileSync(process.env.ARBITER_FAKE_CODEX_OUTPUT, JSON.stringify({ args: process.argv.slice(2), home: process.env.CODEX_HOME, keyLength: key.trim().length, hasAmbientKey: !!process.env.OPENAI_API_KEY }));`);
  if (process.platform === "win32") {
    writeFileSync(path.join(fakeBin, "codex.cmd"), `@echo off\r\n"${process.execPath}" "%~dp0fake-codex.mjs" %*\r\n`);
  } else {
    const executable = path.join(fakeBin, "codex");
    writeFileSync(executable, `#!/bin/sh\nexec "${process.execPath}" "${fakeJs}" "$@"\n`);
    chmodSync(executable, 0o755);
  }
  const marker = path.join(home, "fake-codex-result.json");
  const oldPath = process.env.PATH;
  const oldMarker = process.env.ARBITER_FAKE_CODEX_OUTPUT;
  const oldApiKey = process.env.OPENAI_API_KEY;
  process.env.PATH = `${fakeBin}${path.delimiter}${oldPath || ""}`;
  process.env.ARBITER_FAKE_CODEX_OUTPUT = marker;
  process.env.OPENAI_API_KEY = "dummy-ambient";
  try {
    await runCodex(["login", "--with-api-key"], { home: path.join(home, "api-home"), key: "dummy-key" });
    const received = JSON.parse(readFileSync(marker, "utf8"));
    assert.deepEqual(received.args, ["login", "--with-api-key"]);
    assert.equal(received.home, path.join(home, "api-home"));
    assert.equal(received.keyLength, 9);
    assert.equal(received.hasAmbientKey, false);
  } finally {
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
    if (oldMarker === undefined) delete process.env.ARBITER_FAKE_CODEX_OUTPUT;
    else process.env.ARBITER_FAKE_CODEX_OUTPUT = oldMarker;
    if (oldApiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = oldApiKey;
  }

  const invalid = run("--modules", "unknown", "--no-configs");
  assert.equal(invalid.status, 2, invalid.stdout + invalid.stderr);
  assert.equal(existsSync(path.join(home, ".committee")), false);

  const orchestrationOnlyHome = path.join(home, "orchestration-only");
  const secondCodexHome = path.join(orchestrationOnlyHome, ".codex-sub");
  mkdirSync(secondCodexHome, { recursive: true });
  mkdirSync(path.join(orchestrationOnlyHome, ".paseo"));
  writeFileSync(path.join(orchestrationOnlyHome, ".paseo", "config.json"), JSON.stringify({
    agents: { providers: { "codex-sub": { env: { CODEX_HOME: secondCodexHome } } } },
  }));
  const orchestrationMirrors = [".claude", ".codex", ".agents", ".codex-sub"];
  const orchestrationOnly = runAt(orchestrationOnlyHome, "--modules", "orchestration", "--no-configs");
  assert.equal(orchestrationOnly.status, 0, orchestrationOnly.stdout + orchestrationOnly.stderr);
  assert.equal(existsSync(path.join(orchestrationOnlyHome, ".codex", "skills", "grill-me", "SKILL.md")), false);
  assert.equal(existsSync(path.join(orchestrationOnlyHome, ".codex", "skills", "grilling", "SKILL.md")), false);
  assertSkillMirrors(orchestrationOnlyHome, ponytailSkills, orchestrationMirrors, true);
  assert.ok(existsSync(path.join(orchestrationOnlyHome, ".codex", "skills", "i-have-adhd", "SKILL.md")));

  const loopOnlyHome = path.join(home, "loop-only");
  const loopOnly = runAt(loopOnlyHome, "--modules", "loop", "--no-configs");
  assert.equal(loopOnly.status, 0, loopOnly.stdout + loopOnly.stderr);
  assertSkillMirrors(loopOnlyHome, ponytailSkills, [".claude", ".codex", ".agents"], true);

  const committee = run("--modules", "committee", "--no-configs");
  assert.equal(committee.status, 0, committee.stdout + committee.stderr);
  assert.ok(existsSync(skill("committee")));
  assert.ok(existsSync(skill("committee-member")));
  assert.ok(existsSync(skill("grill-me")));
  assert.ok(existsSync(skill("grilling")));
  assert.ok(existsSync(skill("i-have-adhd")));
  assertSkillMirrors(home, ponytailSkills, [".claude", ".codex", ".agents"], true);
  assert.equal(existsSync(skill("orchestration")), false);
  assert.equal(existsSync(path.join(home, ".committee", "seats.json")), false);

  rmSync(skill("i-have-adhd"));
  const orchestration = run("--modules", "orchestration", "--no-configs");
  assert.equal(orchestration.status, 0, orchestration.stdout + orchestration.stderr);
  assert.ok(existsSync(skill("i-have-adhd")));
  assert.ok(existsSync(skill("orchestration")));
  assert.ok(existsSync(skill("orchestration-role")));
  assertSkillMirrors(home, ponytailSkills, [".claude", ".codex", ".agents"], true);
  assert.equal(existsSync(skill("arbiter-loop")), false);

  const loop = run("--modules", "loop", "--no-configs");
  assert.equal(loop.status, 0, loop.stdout + loop.stderr);
  assert.ok(existsSync(skill("arbiter-loop")));
  assert.ok(existsSync(path.join(home, ".committee", "tests", "run-all.mjs")));
  assert.equal(existsSync(path.join(home, ".committee", "loop.json")), false);
  // A fresh machine gets only local runner files. Pairing keys and remote-host state belong to
  // Paseo's own home and must never appear as a side effect of this installer.
  assert.equal(existsSync(path.join(home, ".paseo")), false);

  const check = run("--modules", "loop", "--no-configs", "--check");
  assert.equal(check.status, 0, check.stdout + check.stderr);
  assert.match(check.stdout, /check: 0 file\(s\) would change/);

  const seats = path.join(home, ".committee", "seats.json");
  assert.equal(run("--modules", "committee").status, 0);
  assert.ok(existsSync(seats));
  assert.equal(existsSync(path.join(home, ".committee", "roles.json")), false);
  const savedSeats = readFileSync(seats, "utf8");
  assert.equal(run("--modules", "orchestration").status, 0);
  assert.ok(existsSync(path.join(home, ".committee", "roles.json")));
  assert.equal(existsSync(path.join(home, ".committee", "loop.json")), false);
  assert.equal(run("--modules", "loop").status, 0);
  assert.ok(existsSync(path.join(home, ".committee", "loop.json")));
  assert.equal(readFileSync(seats, "utf8"), savedSeats);
  console.log("OK modular installer keeps modules and machine settings separate");
} finally {
  if (!path.resolve(home).startsWith(path.resolve(tmpdir()) + path.sep)) {
    throw new Error(`refusing to remove unexpected test directory: ${home}`);
  }
  rmSync(home, { recursive: true, force: true });
}
