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
const { selectedModules, buildSettings, apiProfile, ensureApiHomeConfig, configureIsolatedCodexHome, paseoPluginSupported, probeApiModel, verifyApiModels, runCodex } = await import(pathToFileURL(path.join(repo, "machinery", "setup.mjs")).href);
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
  // Downloaded source ZIPs have no Git index; audit tracked files in a checkout.
  if (existsSync(path.join(repo, ".git"))) {
    const identityFiles = ["server-id", "daemon-keypair.json", "cli-client-id"];
    const tracked = spawnSync("git", ["ls-files", "-z"], { cwd: repo, encoding: "utf8" });
    assert.equal(tracked.status, 0, tracked.stderr);
    const sharedIdentities = tracked.stdout
      .split("\0")
      .filter((file) => identityFiles.includes(path.basename(file)));
    assert.deepEqual(sharedIdentities, [], "shared source must not contain machine identities");
    const identityPaths = identityFiles.flatMap((name) => [name, `packages/cli/${name}`]);
    const ignored = spawnSync("git", ["check-ignore", "--no-index", "--stdin"], {
      cwd: repo,
      input: identityPaths.join("\n") + "\n",
      encoding: "utf8",
    });
    assert.equal(ignored.status, 0, ignored.stderr);
    assert.deepEqual(
      ignored.stdout.trim().split(/\r?\n/),
      identityPaths,
      "machine identities must stay ignored outside .paseo too",
    );
  }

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
  assert.equal(api.env.CODEX_SQLITE_HOME, undefined, "normal account setup does not change SQLite policy");
  assert.equal(apiProfile("C:/Users/Ada/.codex-api", [], {}, true).env.CODEX_SQLITE_HOME,
    "C:/Users/Ada/.codex-api", "opt-in account setup isolates a new API profile's SQLite state");
  assert.equal(apiProfile("C:/Users/Ada/.codex-api", [], { env: { CODEX_SQLITE_HOME: "C:/private/sqlite" } }, true)
    .env.CODEX_SQLITE_HOME, "C:/private/sqlite", "an explicit custom SQLite path is preserved");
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

  const isolatedUserHome = path.join(home, "isolated-subscription");
  const defaultCodexHome = path.join(isolatedUserHome, ".codex");
  const subscriptionHome = path.join(isolatedUserHome, ".codex-paseo-sub");
  const isolatedPaseoHome = path.join(isolatedUserHome, ".paseo");
  const isolatedCommitteeHome = path.join(isolatedUserHome, ".committee");
  for (const directory of [defaultCodexHome, subscriptionHome, isolatedPaseoHome, isolatedCommitteeHome]) {
    mkdirSync(directory, { recursive: true });
  }
  const isolatedApiHome = path.join(isolatedUserHome, ".codex-api");
  mkdirSync(isolatedApiHome);
  const apiAuth = JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "fixture-api-key" });
  writeFileSync(path.join(isolatedApiHome, "auth.json"), apiAuth);
  const apiSqliteConfig = `sqlite_home = ${JSON.stringify(path.join(isolatedUserHome, ".codex-api-sqlite"))}\n`;
  writeFileSync(path.join(isolatedApiHome, "config.toml"), apiSqliteConfig);
  writeFileSync(path.join(defaultCodexHome, "config.toml"),
    `model = "gpt-6-sol"\nmodel_context_window = 1050000\nmodel_auto_compact_token_limit = 900000\nsqlite_home = ${JSON.stringify(path.join(isolatedUserHome, ".codex-app-sqlite"))}\n`);
  writeFileSync(path.join(defaultCodexHome, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", token: "default-only" }));
  writeFileSync(path.join(subscriptionHome, "config.toml"),
    'model_auto_compact_token_limit = 800000\ncustom_setting = true\n');
  const apiProvider = {
    extends: "codex", label: "Codex (API)", env: { CODEX_HOME: isolatedApiHome },
    models: [{ id: "gpt-5.6-luna", isDefault: true }, { id: "gpt-6-luna" }],
  };
  const customSqliteProfile = {
    extends: "codex", label: "Other Codex", env: {
      CODEX_HOME: path.join(isolatedUserHome, ".codex-other"),
      CODEX_SQLITE_HOME: path.join(isolatedUserHome, ".codex-other-sqlite"),
    },
  };
  const isolatedConfigFile = path.join(isolatedPaseoHome, "config.json");
  writeFileSync(isolatedConfigFile, JSON.stringify({ agents: { providers: {
    codex: { label: "Codex (Subscription)", env: { KEEP_SETTING: "yes" } },
    "codex-sub": apiProvider,
    "codex-other": customSqliteProfile,
  } } }, null, 2));
  const rolesFile = path.join(isolatedCommitteeHome, "roles.json");
  const rolesContent = JSON.stringify({ implementer: { provider: "codex", model: "gpt-6-sol", thinking: "max" },
    reviewer: { independentProvider: "codex-sub", independentModel: "gpt-6-luna" } });
  writeFileSync(rolesFile, rolesContent);
  let loginDone = false;
  let reloads = 0;
  const codexCalls = [];
  const fakeSubscriptionCodex = async (args, options = {}) => {
    codexCalls.push({ args, options });
    assert.equal(options.key, undefined, "subscription setup never supplies an API key");
    assert.equal(args.includes("--with-api-key"), false, "subscription setup never uses API-key login");
    if (args[0] === "--version") return { out: "codex 1.0", err: "" };
    assert.equal(options.home, subscriptionHome);
    if (args.join(" ") === "login status") {
      if (!loginDone) throw new Error("not logged in");
      return { out: "Logged in using ChatGPT", err: "" };
    }
    assert.deepEqual(args, ["login"]);
    assert.equal(options.interactive, true);
    assert.equal(existsSync(path.join(subscriptionHome, "auth.json")), false,
      "setup does not copy auth.json before Codex performs login");
    writeFileSync(path.join(subscriptionHome, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", token: "new-only" }));
    loginDone = true;
    return { out: "", err: "" };
  };
  const isolateOptions = { userHome: isolatedUserHome, paseoHome: isolatedPaseoHome,
    codex: fakeSubscriptionCodex, reload: async () => { reloads++; return JSON.stringify({ appliedPaths: ["agents.providers"] }); },
    interactive: true, appSqliteEnvironment: null };
  assert.equal(await configureIsolatedCodexHome(isolateOptions), subscriptionHome);
  const isolatedConfig = JSON.parse(readFileSync(isolatedConfigFile, "utf8"));
  assert.equal(isolatedConfig.agents.providers.codex.env.CODEX_HOME, subscriptionHome);
  assert.equal(isolatedConfig.agents.providers.codex.env.CODEX_SQLITE_HOME, subscriptionHome);
  assert.equal(isolatedConfig.agents.providers.codex.env.KEEP_SETTING, "yes");
  assert.deepEqual(isolatedConfig.agents.providers["codex-sub"], {
    ...apiProvider, env: { ...apiProvider.env, CODEX_SQLITE_HOME: isolatedApiHome },
  }, "API profile keeps its own home and models while gaining a separate SQLite home");
  assert.deepEqual(isolatedConfig.agents.providers["codex-other"], customSqliteProfile,
    "a custom non-app SQLite path is preserved");
  assert.equal(readFileSync(path.join(isolatedApiHome, "auth.json"), "utf8"), apiAuth,
    "API authentication stays untouched");
  assert.equal(readFileSync(rolesFile, "utf8"), rolesContent, "role providers, models, and thinking stay unchanged");
  const subscriptionConfig = readFileSync(path.join(subscriptionHome, "config.toml"), "utf8");
  assert.match(subscriptionConfig, /^model_context_window = 1050000/m);
  assert.match(subscriptionConfig, /^model_auto_compact_token_limit = 800000/m);
  assert.doesNotMatch(subscriptionConfig, /^model =/m, "the user's default model is not copied into the new home");
  assert.doesNotMatch(subscriptionConfig, /^sqlite_home =/m,
    "the Codex app's SQLite override is not copied into the subscription home");
  assert.equal(JSON.parse(readFileSync(path.join(subscriptionHome, "auth.json"), "utf8")).token, "new-only");
  assert.equal(readFileSync(path.join(isolatedApiHome, "config.toml"), "utf8"), apiSqliteConfig,
    "safe explicit API sqlite_home stays untouched");
  assert.equal(reloads, 1);
  assert.equal(codexCalls.filter((call) => call.args.join(" ") === "login").length, 1);
  assert.equal(await configureIsolatedCodexHome(isolateOptions), subscriptionHome);
  assert.equal(reloads, 1, "rerunning setup with unchanged provider config does not reload Paseo");
  assert.equal(readFileSync(path.join(subscriptionHome, "config.toml"), "utf8"), subscriptionConfig);
  assert.equal(readdirSync(path.join(isolatedPaseoHome, "config-backup")).length, 1);
  const mirroredSubscription = runAt(isolatedUserHome, "--modules", "loop", "--no-configs");
  assert.equal(mirroredSubscription.status, 0, mirroredSubscription.stdout + mirroredSubscription.stderr);
  assertSkillMirrors(isolatedUserHome, ponytailSkills, [".codex-paseo-sub"], true);
  assert.ok(existsSync(path.join(subscriptionHome, "skills", "arbiter-loop", "SKILL.md")));
  assert.equal(readFileSync(rolesFile, "utf8"), rolesContent);
  assert.equal(readFileSync(path.join(isolatedApiHome, "auth.json"), "utf8"), apiAuth,
    "skill installation does not rewrite API authentication");

  const noTerminalHome = path.join(home, "isolated-no-terminal");
  const noTerminalPaseo = path.join(noTerminalHome, ".paseo");
  mkdirSync(noTerminalPaseo, { recursive: true });
  writeFileSync(path.join(noTerminalPaseo, "config.json"), JSON.stringify({ agents: { providers: {
    codex: { label: "Codex (Subscription)" }, "codex-sub": apiProvider,
  } } }));
  const noTerminalBefore = readFileSync(path.join(noTerminalPaseo, "config.json"));
  await assert.rejects(configureIsolatedCodexHome({ userHome: noTerminalHome, paseoHome: noTerminalPaseo,
    codex: async (args) => args[0] === "--version" ? { out: "codex 1.0" } : Promise.reject(new Error("not logged in")),
    interactive: false, appSqliteEnvironment: null }), /interactive terminal/);
  assert.deepEqual(readFileSync(path.join(noTerminalPaseo, "config.json")), noTerminalBefore);
  assert.equal(existsSync(path.join(noTerminalHome, ".codex-paseo-sub", "auth.json")), false);

  const apiCollisionHome = path.join(home, "isolated-api-collision");
  const apiCollisionPaseo = path.join(apiCollisionHome, ".paseo");
  const apiCollisionSubscription = path.join(apiCollisionHome, ".codex-paseo-sub");
  mkdirSync(apiCollisionPaseo, { recursive: true });
  mkdirSync(apiCollisionSubscription);
  writeFileSync(path.join(apiCollisionSubscription, "auth.json"), JSON.stringify({ auth_mode: "apikey" }));
  writeFileSync(path.join(apiCollisionPaseo, "config.json"), JSON.stringify({ agents: { providers: {
    codex: { label: "Codex (Subscription)" }, "codex-sub": apiProvider,
  } } }));
  await assert.rejects(configureIsolatedCodexHome({ userHome: apiCollisionHome, paseoHome: apiCollisionPaseo,
    codex: async () => { throw new Error("Codex CLI must not run for an API-key collision"); },
    interactive: true, appSqliteEnvironment: null }), /will not be overwritten/);
  assert.equal(existsSync(path.join(apiCollisionPaseo, "config-backup")), false);

  const sqliteCollisionHome = path.join(home, "isolated-sqlite-collision");
  const sqliteCollisionPaseo = path.join(sqliteCollisionHome, ".paseo");
  mkdirSync(sqliteCollisionPaseo, { recursive: true });
  const sqliteCollisionConfig = path.join(sqliteCollisionPaseo, "config.json");
  writeFileSync(sqliteCollisionConfig, JSON.stringify({ agents: { providers: {
    codex: { label: "Codex (Subscription)" },
    "codex-sub": { ...apiProvider, env: { ...apiProvider.env,
      CODEX_SQLITE_HOME: path.join(sqliteCollisionHome, ".codex") } },
  } } }));
  const sqliteCollisionBefore = readFileSync(sqliteCollisionConfig);
  await assert.rejects(configureIsolatedCodexHome({ userHome: sqliteCollisionHome,
    paseoHome: sqliteCollisionPaseo, codex: async () => { throw new Error("Codex CLI must not run"); },
    interactive: true, appSqliteEnvironment: null }), /another account's history/);
  assert.deepEqual(readFileSync(sqliteCollisionConfig), sqliteCollisionBefore);
  assert.equal(existsSync(path.join(sqliteCollisionPaseo, "config-backup")), false);

  const sqliteOverrideCases = [
    { name: "app-uses-subscription", app: (h) => h.subscription, error: /Codex app already uses/ },
    { name: "subscription-uses-app", app: (h) => h.appSqlite,
      subscription: (h) => h.appSqlite, error: /overrides SQLite into another home/ },
    { name: "subscription-uses-other", subscription: (h) => path.join(h.root, "other-sqlite"),
      error: /overrides SQLite into another home/ },
    { name: "api-uses-app", app: (h) => h.appSqlite,
      api: (h) => h.appSqlite, error: /routes SQLite into another account's history/ },
    { name: "api-uses-subscription", api: (h) => h.subscription,
      error: /routes SQLite into another account's history/ },
  ];
  for (const scenario of sqliteOverrideCases) {
    const root = path.join(home, `sqlite-override-${scenario.name}`);
    const homes = { root, app: path.join(root, ".codex"),
      subscription: path.join(root, ".codex-paseo-sub"),
      api: path.join(root, ".codex-api"), appSqlite: path.join(root, ".codex-app-sqlite") };
    const paseoHome = path.join(root, ".paseo");
    for (const directory of [homes.app, homes.subscription, homes.api, paseoHome]) {
      mkdirSync(directory, { recursive: true });
    }
    for (const [kind, directory] of [["app", homes.app], ["subscription", homes.subscription], ["api", homes.api]]) {
      if (scenario[kind]) writeFileSync(path.join(directory, "config.toml"),
        `sqlite_home = ${JSON.stringify(scenario[kind](homes))}\n`);
    }
    const file = path.join(paseoHome, "config.json");
    writeFileSync(file, JSON.stringify({ agents: { providers: {
      codex: { label: "Codex (Subscription)" },
      "codex-sub": { ...apiProvider, env: { CODEX_HOME: homes.api } },
    } } }));
    const before = readFileSync(file);
    await assert.rejects(configureIsolatedCodexHome({ userHome: root, paseoHome,
      codex: async () => { throw new Error("Codex CLI must not run before SQLite preflight"); },
      reload: async () => { throw new Error("Paseo reload must not run before SQLite preflight"); },
      interactive: true, appSqliteEnvironment: null }), scenario.error);
    assert.deepEqual(readFileSync(file), before, `${scenario.name} leaves Paseo config untouched`);
    assert.equal(existsSync(path.join(paseoHome, "config-backup")), false);
  }

  for (const failure of ["reload-error", "not-applied"]) {
    const rollbackHome = path.join(home, `isolated-${failure}`);
    const rollbackPaseo = path.join(rollbackHome, ".paseo");
    const rollbackSubscription = path.join(rollbackHome, ".codex-paseo-sub");
    mkdirSync(rollbackPaseo, { recursive: true });
    mkdirSync(rollbackSubscription);
    writeFileSync(path.join(rollbackSubscription, "auth.json"), JSON.stringify({ auth_mode: "chatgpt" }));
    const rollbackConfig = path.join(rollbackPaseo, "config.json");
    writeFileSync(rollbackConfig, JSON.stringify({ agents: { providers: {
      codex: { label: "Codex (Subscription)" }, "codex-sub": apiProvider,
    } } }));
    const original = readFileSync(rollbackConfig);
    let reloadCount = 0;
    await assert.rejects(configureIsolatedCodexHome({ userHome: rollbackHome, paseoHome: rollbackPaseo,
      codex: async (args) => args[0] === "--version" ? { out: "codex 1.0" } : { out: "Logged in using ChatGPT" },
      reload: async () => {
        reloadCount++;
        if (reloadCount === 1 && failure === "reload-error") throw new Error("simulated reload failure");
        return JSON.stringify({ appliedPaths: reloadCount === 1 ? [] : ["agents.providers"] });
      }, interactive: false, appSqliteEnvironment: null }), /previous Paseo config restored/);
    assert.equal(reloadCount, 2, "a failed reload is followed by a rollback reload");
    assert.deepEqual(readFileSync(rollbackConfig), original, "failed isolation restores exact previous config bytes");
    assert.deepEqual(JSON.parse(readFileSync(rollbackConfig, "utf8")).agents.providers["codex-sub"], apiProvider);
  }

  const fakeBin = path.join(home, "fake-bin");
  mkdirSync(fakeBin);
  const fakeJs = path.join(fakeBin, "fake-codex.mjs");
  writeFileSync(fakeJs, `import fs from "node:fs"; let key = ""; for await (const data of process.stdin) key += data; fs.writeFileSync(process.env.ARBITER_FAKE_CODEX_OUTPUT, JSON.stringify({ args: process.argv.slice(2), home: process.env.CODEX_HOME, sqliteHome: process.env.CODEX_SQLITE_HOME, keyLength: key.trim().length, hasAmbientKey: !!process.env.OPENAI_API_KEY, hasAmbientAccessToken: !!process.env.CODEX_ACCESS_TOKEN }));`);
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
  const oldSqliteHome = process.env.CODEX_SQLITE_HOME;
  const oldAccessToken = process.env.CODEX_ACCESS_TOKEN;
  process.env.PATH = `${fakeBin}${path.delimiter}${oldPath || ""}`;
  process.env.ARBITER_FAKE_CODEX_OUTPUT = marker;
  process.env.OPENAI_API_KEY = "dummy-ambient";
  process.env.CODEX_SQLITE_HOME = path.join(home, "ambient-app-history");
  process.env.CODEX_ACCESS_TOKEN = "dummy-ambient-access-token";
  try {
    await runCodex(["login", "--with-api-key"], { home: path.join(home, "api-home"), key: "dummy-key" });
    const received = JSON.parse(readFileSync(marker, "utf8"));
    assert.deepEqual(received.args, ["login", "--with-api-key"]);
    assert.equal(received.home, path.join(home, "api-home"));
    assert.equal(received.sqliteHome, path.join(home, "api-home"), "explicit home overrides ambient SQLite path");
    assert.equal(received.keyLength, 9);
    assert.equal(received.hasAmbientKey, false);
    assert.equal(received.hasAmbientAccessToken, false, "home-specific login ignores ambient access tokens");
  } finally {
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
    if (oldMarker === undefined) delete process.env.ARBITER_FAKE_CODEX_OUTPUT;
    else process.env.ARBITER_FAKE_CODEX_OUTPUT = oldMarker;
    if (oldApiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = oldApiKey;
    if (oldSqliteHome === undefined) delete process.env.CODEX_SQLITE_HOME;
    else process.env.CODEX_SQLITE_HOME = oldSqliteHome;
    if (oldAccessToken === undefined) delete process.env.CODEX_ACCESS_TOKEN;
    else process.env.CODEX_ACCESS_TOKEN = oldAccessToken;
  }

  const checkHome = path.join(home, "isolation-check-only");
  const checkPaseo = path.join(checkHome, ".paseo");
  mkdirSync(checkPaseo, { recursive: true });
  const checkConfig = path.join(checkPaseo, "config.json");
  writeFileSync(checkConfig, JSON.stringify({ agents: { providers: {
    codex: { label: "Codex (Subscription)" }, "codex-sub": apiProvider,
  } } }));
  const beforeCheck = readFileSync(checkConfig);
  const fakePaseo = path.join(home, process.platform === "win32" ? "fake-paseo.cmd" : "fake-paseo");
  if (process.platform === "win32") {
    writeFileSync(fakePaseo, '@echo off\r\necho {"localDaemon":"running","daemonVersion":"0.9.1"}\r\n');
  } else {
    writeFileSync(fakePaseo, '#!/bin/sh\nprintf \'%s\\n\' \'{"localDaemon":"running","daemonVersion":"0.9.1"}\'\n');
    chmodSync(fakePaseo, 0o755);
  }
  const checkEnv = { ...process.env, HOME: checkHome, USERPROFILE: checkHome,
    PASEO_HOME: checkPaseo, PASEO_CLI: fakePaseo };
  delete checkEnv.PASEO_HOST;
  delete checkEnv.COMMITTEE_HOME;
  const checkOnly = spawnSync(process.execPath,
    [path.join(repo, "machinery", "setup.mjs"), "--check", "--skip-plugin", "--isolate-codex-history", "--lang", "en"],
    { cwd: repo, env: checkEnv, encoding: "utf8", timeout: 60_000 });
  assert.equal(checkOnly.status, 0, checkOnly.stdout + checkOnly.stderr);
  assert.deepEqual(readFileSync(checkConfig), beforeCheck, "--check leaves Paseo config unchanged");
  assert.equal(existsSync(path.join(checkHome, ".codex-paseo-sub")), false,
    "--check does not create a Codex home or start login");
  assert.equal(existsSync(path.join(checkHome, ".committee")), false, "--check does not install runners");

  const invalid = run("--modules", "unknown", "--no-configs");
  assert.equal(invalid.status, 2, invalid.stdout + invalid.stderr);
  assert.equal(existsSync(path.join(home, ".committee")), false);

  const orchestrationOnlyHome = path.join(home, "orchestration-only");
  const secondCodexHome = path.join(orchestrationOnlyHome, ".codex-sub");
  const secondClaudeHome = path.join(orchestrationOnlyHome, ".claude-school");
  mkdirSync(secondCodexHome, { recursive: true });
  mkdirSync(secondClaudeHome, { recursive: true });
  mkdirSync(path.join(orchestrationOnlyHome, ".paseo"));
  writeFileSync(path.join(orchestrationOnlyHome, ".paseo", "config.json"), JSON.stringify({
    agents: { providers: {
      "codex-sub": { env: { CODEX_HOME: secondCodexHome } },
      "claude-school": { extends: "claude", env: { CLAUDE_CONFIG_DIR: secondClaudeHome } },
    } },
  }));
  const orchestrationMirrors = [".claude", ".codex", ".agents", ".codex-sub", ".claude-school"];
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

  const existingHome = path.join(home, "existing-machine");
  const existingPaseo = path.join(existingHome, ".paseo");
  mkdirSync(existingPaseo, { recursive: true });
  const existingState = {
    "server-id": "srv_existing_machine\n",
    "daemon-keypair.json": JSON.stringify({
      v: 2,
      publicKeyB64: "test-public",
      secretKeyB64: "test-secret",
    }),
    "cli-client-id": "cid_existing_machine\n",
    "config.json": JSON.stringify({ relay: { enabled: true }, agents: { providers: {} } }),
    "agents/existing-agent.json": JSON.stringify({
      id: "existing-agent",
      title: "Keep my conversation",
    }),
  };
  for (const [name, content] of Object.entries(existingState)) {
    const file = path.join(existingPaseo, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  for (const flags of [[], [], ["--check"]]) {
    const installed = runAt(existingHome, "--modules", "loop", "--no-configs", ...flags);
    assert.equal(installed.status, 0, installed.stdout + installed.stderr);
    for (const [name, content] of Object.entries(existingState)) {
      assert.equal(
        readFileSync(path.join(existingPaseo, name), "utf8"),
        content,
        `install, update, and check preserve this machine's ${name}`,
      );
    }
    assertSkillMirrors(
      existingHome,
      ["committee", "arbiter-loop", "orchestration"],
      [".claude", ".codex", ".agents"],
      true,
    );
  }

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
    // eslint-disable-next-line no-unsafe-finally -- Unsafe cleanup must never run, even after a test fails.
    throw new Error(`refusing to remove unexpected test directory: ${home}`);
  }
  rmSync(home, { recursive: true, force: true });
}
