#!/usr/bin/env node
// First-run installer. Builds and checks the plugin, installs the selected runners, then asks the
// operator to choose Paseo role profiles. Existing machine settings are kept by default.

import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  assertShellSafe, parseJsonArray, parseJsonObject, providerFamily, resolvePaseo, runPaseo,
  sleep, winQuote,
} from "./committee/lib/paseo-transport.mjs";
import { checkFastBridge } from "./committee/lib/paseo-fast-launch.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN = path.join(REPO, "committee-plugin");
let COMMITTEE = process.env.COMMITTEE_HOME || path.join(homedir(), ".committee");
const PASEO_HOME = process.env.PASEO_HOME || path.join(homedir(), ".paseo");
let language = "en";
const say = (ko, en) => language === "ko" ? ko : en;

export class PromptSession {
  constructor() { this.rl = createInterface({ input: process.stdin, output: process.stdout }); }
  question(text) { return this.rl.question(text); }
  async secret(text) {
    this.rl.close();
    this.rl = null;
    const value = await new Promise((resolve, reject) => {
      let secret = "";
      const input = process.stdin;
      const previousRaw = input.isRaw;
      process.stdout.write(text);
      input.setRawMode(true);
      input.resume();
      const finish = (error) => {
        input.off("data", onData);
        input.setRawMode(Boolean(previousRaw));
        process.stdout.write("\n");
        if (error) reject(error);
        else resolve(secret);
      };
      const onData = (bytes) => {
        for (const char of bytes.toString("utf8").replace(/\u001b\[(?:200|201)~/g, "")) {
          if (char === "\r" || char === "\n") return finish(null);
          if (char === "\u0003") return finish(new Error("cancelled"));
          if (char === "\u007f" || char === "\b") secret = secret.slice(0, -1);
          else if (char >= " " && char !== "\u001b") secret += char;
        }
      };
      input.on("data", onData);
    });
    this.rl = createInterface({ input: process.stdin, output: process.stdout });
    return value;
  }
  close() { this.rl?.close(); }
}

export function selectedModules(raw = "loop") {
  const names = raw.split(",").map((name) => name.trim());
  if (names.some((name) => !["committee", "orchestration", "loop"].includes(name))) {
    throw new Error("--modules must contain committee, orchestration, and/or loop");
  }
  const modules = new Set(names);
  if (modules.has("loop")) {
    modules.add("committee");
    modules.add("orchestration");
  }
  return modules;
}

export function paseoPluginSupported(version) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:\+[0-9A-Za-z.-]+)?$/.exec(String(version || ""));
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return major > 0 || minor > 9 || (minor === 9 && patch >= 1);
}

export function buildSettings(primary, independent, modules, previous = {}) {
  const replace = (old, profile) => {
    const next = { ...(old || {}), provider: profile.provider, model: profile.model, mode: profile.mode };
    if (profile.thinking) next.thinking = profile.thinking;
    else delete next.thinking;
    delete next.fast;
    return next;
  };
  const docs = {};
  if (modules.has("committee")) {
    const old = previous.seats || {};
    docs.seats = {
      ...old,
      maxRounds: old.maxRounds ?? 3,
      c1: replace(old.c1, primary),
      c2: replace(old.c2, independent),
    };
  }
  if (modules.has("orchestration")) {
    const old = previous.roles || {};
    const reviewer = replace(old.reviewer, primary);
    reviewer.independentProvider = independent.provider;
    reviewer.independentModel = independent.model;
    if (independent.thinking) reviewer.independentThinking = independent.thinking;
    else delete reviewer.independentThinking;
    reviewer.independentMode = independent.mode;
    delete reviewer.independentFast;
    docs.roles = {
      ...old,
      finder: replace(old.finder, primary),
      implementer: replace(old.implementer, primary),
      reviewer,
    };
  }
  if (modules.has("loop")) {
    const old = previous.loop || {};
    docs.loop = {
      ...old,
      arbiter: replace(old.arbiter, primary),
      orchestrator: replace(old.orchestrator, primary),
    };
  }
  return docs;
}

function optionsFrom(argv) {
  const allowed = new Set(["--modules", "--home", "--lang", "--reconfigure", "--skip-plugin", "--configure-only", "--frozen-deps", "--isolate-codex-history", "--check", "--help"]);
  for (const arg of argv) {
    if (arg.startsWith("--") && !allowed.has(arg)) throw new Error(`unknown option: ${arg}`);
  }
  const index = argv.indexOf("--modules");
  const value = index < 0 ? "loop" : argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error("--modules needs a value");
  const homeIndex = argv.indexOf("--home");
  const homeValue = homeIndex < 0 ? null : argv[homeIndex + 1];
  if (homeIndex >= 0 && (!homeValue || homeValue.startsWith("--"))) throw new Error("--home needs a directory");
  const langIndex = argv.indexOf("--lang");
  const langValue = langIndex < 0 ? null : argv[langIndex + 1];
  if (langIndex >= 0 && !["ko", "en"].includes(langValue)) throw new Error("--lang must be ko or en");
  return {
    modules: selectedModules(value),
    rawModules: value,
    reconfigure: argv.includes("--reconfigure"),
    skipPlugin: argv.includes("--skip-plugin"),
    configureOnly: argv.includes("--configure-only"),
    frozenDeps: argv.includes("--frozen-deps"),
    isolateCodexHistory: argv.includes("--isolate-codex-history"),
    check: argv.includes("--check"),
    help: argv.includes("--help"),
    home: homeValue ? path.resolve(homeValue) : null,
    lang: langValue,
  };
}

function runCommand(file, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      cwd: REPO, shell: false, windowsHide: true, stdio: "inherit",
    });
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? resolve() : reject(new Error(`${file} exited with ${code}`)));
  });
}

function npmCli() {
  const nodeDir = path.dirname(process.execPath);
  return [
    path.join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ].find(existsSync);
}

function runNpm(args) {
  const cli = npmCli();
  if (cli) return runCommand(process.execPath, [cli, ...args]);
  if (process.platform === "win32") throw new Error("npm-cli.js was not found beside Node.js; install Node with npm.");
  return runCommand("npm", args);
}

async function paseo(args, timeoutMs = 120_000) {
  const safe = assertShellSafe(resolvePaseo(), args);
  if (!safe.ok) throw new Error(`${safe.reason}: ${safe.detail}`);
  const result = await runPaseo(args, { timeoutMs });
  if (result.code !== 0) throw new Error(`paseo ${args.join(" ")}: ${result.err || result.out}`);
  return result.out;
}

async function daemonReady(start) {
  const status = () => paseo(["daemon", "status", "--json"]).then(parseJsonObject);
  let current = await status();
  if (current?.localDaemon === "running") return true;
  if (!start) return false;
  console.log(say("Paseo 데몬이 꺼져 있어 시작합니다.", "Paseo daemon is stopped; starting it now."));
  await paseo(["start"]);
  for (let attempt = 0; attempt < 40; attempt++) {
    await sleep(500);
    current = await status();
    if (current?.localDaemon === "running") return true;
  }
  throw new Error("Paseo daemon did not become ready; inspect `paseo daemon status`.");
}

async function pick(question, items, rl, defaultIndex = -1) {
  if (!items.length) throw new Error(say(`${question}에 사용할 수 있는 항목이 없습니다. 제공자 로그인 상태를 확인하세요.`,
    `No choices available for ${question}; check provider login status.`));
  console.log(`\n${question}`);
  items.forEach((item, index) => console.log(`  ${index + 1}) ${item.label ?? item.id}${item.id ? ` [${item.id}]` : ""}`));
  for (;;) {
    const suffix = defaultIndex >= 0 ? ` [${defaultIndex + 1}]` : "";
    const answer = (await rl.question(say(`번호 선택${suffix}: `, `Choose a number${suffix}: `))).trim();
    const number = answer ? Number(answer) : defaultIndex + 1;
    if (Number.isInteger(number) && number >= 1 && number <= items.length) return items[number - 1];
    console.log(say(`1부터 ${items.length}까지 입력하세요.`, `Enter a number from 1 to ${items.length}.`));
  }
}

async function pickProfile(row, client, rl) {
  const id = row.provider;
  const [modelResult, modeResult] = await Promise.all([
    client.providers.listModels(id), client.providers.listModes(id),
  ]);
  if (modelResult.error || modeResult.error) {
    throw new Error(`${id}: ${modelResult.error || modeResult.error}`);
  }
  const models = (modelResult.models || []).filter((m) => m.isSelectable !== false);
  const model = await pick(say(`${row.label}: 모델`, `${row.label}: model`), models.map((m) => ({ ...m, label: m.label || m.id })), rl);
  const thinking = model.thinkingOptions?.length
    ? await pick(say(`${row.label}: 추론 단계`, `${row.label}: reasoning`), model.thinkingOptions,
      rl, model.thinkingOptions.findIndex((t) => t.id === model.defaultThinkingOptionId))
    : null;
  const modes = modeResult.modes || [];
  const family = providerFamily(id);
  const preferred = family === "codex" ? "full-access" : family === "claude" ? "bypassPermissions" : null;
  const mode = await pick(say(`${row.label}: 권한 모드 (중단 없이 파일을 쓸 수 있어야 함)`,
    `${row.label}: permission mode (must allow unattended file writes)`), modes,
    rl, modes.findIndex((m) => m.id === preferred));
  return { provider: id, model: model.id, thinking: thinking?.id || "", mode: mode.id };
}

function existingSettings(modules) {
  const names = [
    ...(modules.has("committee") ? ["seats"] : []),
    ...(modules.has("orchestration") ? ["roles"] : []),
    ...(modules.has("loop") ? ["loop"] : []),
  ];
  const docs = {};
  const present = [];
  for (const name of names) {
    const file = path.join(COMMITTEE, `${name}.json`);
    if (!existsSync(file)) continue;
    try {
      docs[name] = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      throw new Error(`${file} is invalid JSON: ${error.message}`, { cause: error });
    }
    present.push(name);
  }
  return { names, docs, present };
}

function writeSettings(docs, names, reconfigure) {
  mkdirSync(COMMITTEE, { recursive: true });
  const overwrites = names.filter((name) => existsSync(path.join(COMMITTEE, `${name}.json`)));
  if (reconfigure && overwrites.length) {
    const backup = path.join(COMMITTEE, "config-backup", new Date().toISOString().replace(/[:.]/g, "-"));
    mkdirSync(backup, { recursive: true });
    for (const name of overwrites) copyFileSync(path.join(COMMITTEE, `${name}.json`), path.join(backup, `${name}.json`));
    console.log(say(`기존 설정 백업: ${backup}`, `Existing settings backed up to ${backup}`));
  }
  for (const name of names) {
    writeFileSync(path.join(COMMITTEE, `${name}.json`), JSON.stringify(docs[name], null, 2) + "\n");
    console.log(say(`${name}.json 저장 완료`, `Saved ${name}.json`));
  }
}

function pluginSwitchEnabled() {
  try {
    return JSON.parse(readFileSync(path.join(PASEO_HOME, "config.json"), "utf8")).pluginsEnabled === true;
  } catch {
    return false;
  }
}

function readPaseoConfig() {
  return JSON.parse(readFileSync(path.join(PASEO_HOME, "config.json"), "utf8"));
}

function authMode(home) {
  try {
    const mode = JSON.parse(readFileSync(path.join(home, "auth.json"), "utf8")).auth_mode;
    return mode === "api" ? "apikey" : mode || null;
  } catch {
    return null;
  }
}

function codexCommand() {
  if (process.platform !== "win32") return "codex";
  const result = spawnSync("where.exe", ["codex"], { encoding: "utf8", windowsHide: true });
  const command = result.stdout?.split(/\r?\n/).map((line) => line.trim())
    .find((line) => /\.(?:cmd|exe)$/i.test(line) && existsSync(line));
  if (!command) throw new Error("Codex CLI was not found on PATH; install it first.");
  return command;
}

export function runCodex(args, { home, key, interactive = false } = {}) {
  return new Promise((resolve, reject) => {
    const cli = codexCommand();
    const shell = process.platform === "win32" && /\.cmd$/i.test(cli);
    if (shell) {
      const safe = assertShellSafe(cli, args);
      if (!safe.ok) return reject(new Error(`${safe.reason}: ${safe.detail}`));
    }
    const command = shell ? [winQuote(cli), ...args.map(winQuote)].join(" ") : cli;
    const env = { ...process.env, ...(home ? { CODEX_HOME: home, CODEX_SQLITE_HOME: home } : {}) };
    // The selected CODEX_HOME must decide which login is used; ambient credentials could otherwise
    // make an empty home look signed in (or override the key supplied on stdin).
    delete env.OPENAI_API_KEY;
    delete env.CODEX_API_KEY;
    if (home) delete env.CODEX_ACCESS_TOKEN;
    const child = spawn(command, shell ? [] : args, {
      shell,
      windowsHide: true,
      env,
      stdio: interactive ? "inherit" : ["pipe", "pipe", "pipe"],
    });
    let out = "", err = "";
    if (!interactive) {
      child.stdout.on("data", (data) => (out += data));
      child.stderr.on("data", (data) => (err += data));
      child.stdin.end(key === undefined ? "" : `${key}\n`);
    }
    child.on("error", reject);
    child.on("close", (code) => code === 0
      ? resolve({ out, err })
      : reject(new Error(`codex ${args.join(" ")} failed: ${(err || out || `exit ${code}`)
        .replace(/sk-[A-Za-z0-9*_-]+/g, "[redacted]")}`)));
  });
}

async function ensureCodexCli(codex = runCodex, install = () => runNpm(["install", "-g", "@openai/codex@latest"])) {
  try {
    await codex(["--version"]);
  } catch (error) {
    if (!/not found on PATH|ENOENT/i.test(error.message)) throw error;
    console.log(say("Codex CLI가 없어 npm으로 설치합니다.", "Codex CLI is missing; installing it with npm."));
    await install();
    await codex(["--version"]);
  }
}

export function ensureApiHomeConfig(home) {
  mkdirSync(home, { recursive: true });
  const file = path.join(home, "config.toml");
  const raw = existsSync(file) ? readFileSync(file, "utf8") : "";
  const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
  const text = raw.slice(bom.length);
  const store = /^\s*cli_auth_credentials_store\s*=\s*["']([^"']+)["']/m.exec(text)?.[1];
  const method = /^\s*forced_login_method\s*=\s*["']([^"']+)["']/m.exec(text)?.[1];
  if ((store && store !== "file") || (method && method !== "api")) {
    throw new Error(`${file} uses another credential store or login method; choose a different API home.`);
  }
  const lines = [
    ...(!store ? ['cli_auth_credentials_store = "file"'] : []),
    ...(!method ? ['forced_login_method = "api"'] : []),
  ];
  if (lines.length) {
    if (existsSync(file)) {
      copyFileSync(file, `${file}.bak-setup-${new Date().toISOString().replace(/[:.]/g, "-")}`);
    }
    writeFileSync(file, `${bom}${lines.join("\n")}\n${text}`);
  }
}

export function apiProfile(home, models, previous = {}, isolateSqlite = false) {
  return {
    ...previous,
    extends: "codex",
    label: "Codex (API)",
    env: { ...(previous.env || {}), CODEX_HOME: home,
      ...(isolateSqlite && !previous.env?.CODEX_SQLITE_HOME ? { CODEX_SQLITE_HOME: home } : {}) },
    models: models.map((model, index) => ({
      id: model.id,
      label: model.label || model.id,
      isDefault: index === 0,
      thinkingOptions: (model.thinkingOptions || []).map((thinking) => ({
        id: thinking.id,
        label: thinking.label || thinking.id,
        ...(thinking.id === model.defaultThinkingOptionId ? { isDefault: true } : {}),
      })),
    })),
  };
}

/** A short, non-stored API request proves access; a model picker cannot prove account rights. */
export async function probeApiModel(key, model, fetcher = fetch) {
  let response;
  try {
    response = await fetcher("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        input: "Reply with OK.",
        ...(model === "gpt-5.6-luna" || model === "gpt-6-luna" ? { reasoning: { effort: "none" } } : {}),
        max_output_tokens: 32,
        store: false,
      }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new Error(`Could not reach the OpenAI API to verify ${model}; no model list was changed.`);
  }
  if (response.ok) {
    let body;
    try { body = await response.json(); } catch { /* an unreadable success is not verification */ }
    if (body?.object === "response" && ["completed", "incomplete"].includes(body.status)) return true;
    throw new Error(`OpenAI API returned an unreadable response for ${model}; no model list was changed.`);
  }
  if ([400, 403, 404].includes(response.status)) return false;
  throw new Error(`OpenAI API verification for ${model} returned HTTP ${response.status}; no model list was changed.`);
}

export async function verifyApiModels(key, available, previous = [], extraIds = [], probe = probeApiModel) {
  const offered = new Set(available.map((model) => model.id));
  const oldDefault = previous.find((model) => model.isDefault)?.id;
  const candidates = [...new Set([oldDefault, ...previous.map((model) => model.id),
    "gpt-5.6-luna", "gpt-6-luna", ...extraIds].filter(Boolean))];
  const results = [];
  for (const id of candidates) {
    if (offered.has(id)) results.push({ id, works: await probe(key, id) });
  }
  return results;
}

function backupPaseoConfig(paseoHome = PASEO_HOME) {
  const file = path.join(paseoHome, "config.json");
  const backup = path.join(paseoHome, "config-backup", new Date().toISOString().replace(/[:.]/g, "-"));
  mkdirSync(backup, { recursive: true });
  copyFileSync(file, path.join(backup, "config.json"));
  return backup;
}

const CONTEXT_SETTINGS = ["model_context_window", "model_auto_compact_token_limit"];

function topLevelSetting(text, name) {
  for (const line of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) break;
    const match = new RegExp(`^\\s*${name}\\s*=\\s*([^#]*?)\\s*(?:#.*)?$`).exec(line);
    if (match) return match[1].trim();
  }
  return null;
}

function configuredSqliteHome(home) {
  const file = path.join(home, "config.toml");
  if (!existsSync(file)) return null;
  const raw = topLevelSetting(readFileSync(file, "utf8"), "sqlite_home");
  if (raw === null) return null;
  let value;
  try {
    value = raw.startsWith('"') ? JSON.parse(raw) :
      raw.startsWith("'") && raw.endsWith("'") ? raw.slice(1, -1) : null;
  } catch { /* ambiguous TOML path: do not guess where history will go */ }
  if (typeof value !== "string" || !path.isAbsolute(value)) {
    throw new Error(`${file} has a non-absolute or unreadable sqlite_home; resolve it before isolating Codex history.`);
  }
  return value;
}

function sameFilesystemPath(a, b) {
  const canonical = (value) => {
    const resolved = path.resolve(value);
    let actual;
    try { actual = realpathSync(resolved); } catch { actual = resolved; }
    return process.platform === "win32" ? actual.toLowerCase() : actual;
  };
  return canonical(a) === canonical(b);
}

export function seedSubscriptionContextSettings(sourceHome, subscriptionHome) {
  const sourceFile = path.join(sourceHome, "config.toml");
  if (!existsSync(sourceFile)) return;
  const source = readFileSync(sourceFile, "utf8");
  const file = path.join(subscriptionHome, "config.toml");
  const raw = existsSync(file) ? readFileSync(file, "utf8") : "";
  const additions = CONTEXT_SETTINGS.flatMap((name) => {
    const value = topLevelSetting(source, name);
    return value && /^\d+$/.test(value) && topLevelSetting(raw, name) === null ? [`${name} = ${value}`] : [];
  });
  if (!additions.length) return;
  if (existsSync(file)) copyFileSync(file, `${file}.bak-setup-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
  writeFileSync(file, `${bom}${additions.join("\n")}\n${raw.slice(bom.length)}`);
}

export async function configureIsolatedCodexHome({
  userHome = homedir(), paseoHome = PASEO_HOME, codex = runCodex,
  installCodex = () => runNpm(["install", "-g", "@openai/codex@latest"]),
  reload = () => paseo(["daemon", "reload", "--json"]),
  interactive = process.stdin.isTTY,
  appSqliteEnvironment = process.env.CODEX_SQLITE_HOME,
} = {}) {
  const subscriptionHome = path.join(userHome, ".codex-paseo-sub");
  const appHome = path.join(userHome, ".codex");
  const appConfiguredSqlite = configuredSqliteHome(appHome);
  if (!appConfiguredSqlite && appSqliteEnvironment && !path.isAbsolute(appSqliteEnvironment)) {
    throw new Error("The app's CODEX_SQLITE_HOME is relative; resolve it before isolating Codex history.");
  }
  const appSqliteHome = appConfiguredSqlite || appSqliteEnvironment || appHome;
  if (sameFilesystemPath(appSqliteHome, subscriptionHome)) {
    throw new Error("The Codex app already uses the proposed subscription SQLite home; choose a separate home.");
  }
  const subscriptionConfiguredSqlite = configuredSqliteHome(subscriptionHome);
  if (subscriptionConfiguredSqlite && !sameFilesystemPath(subscriptionConfiguredSqlite, subscriptionHome)) {
    throw new Error(`${subscriptionHome}/config.toml overrides SQLite into another home; choose a dedicated sqlite_home.`);
  }
  const configFile = path.join(paseoHome, "config.json");
  const config = JSON.parse(readFileSync(configFile, "utf8"));
  const providers = config.agents?.providers || {};
  const oldCodex = providers.codex || {};
  const existingHome = oldCodex.env?.CODEX_HOME;
  if (existingHome && (!path.isAbsolute(existingHome) || !sameFilesystemPath(existingHome, subscriptionHome))) {
    throw new Error(`Paseo Codex already uses ${existingHome}; leave that login unchanged or configure it manually.`);
  }
  const existingSqliteHome = oldCodex.env?.CODEX_SQLITE_HOME;
  if (existingSqliteHome && (!path.isAbsolute(existingSqliteHome) ||
      (!sameFilesystemPath(existingSqliteHome, appHome) && !sameFilesystemPath(existingSqliteHome, subscriptionHome)))) {
    throw new Error(`Paseo Codex already uses another CODEX_SQLITE_HOME (${existingSqliteHome}); leave it unchanged or configure it manually.`);
  }
  const derivedUpdates = {};
  for (const [id, profile] of Object.entries(providers)) {
    if (id === "codex" || profile?.extends !== "codex") continue;
    const ownHome = profile.env?.CODEX_HOME;
    const ownSqliteHome = profile.env?.CODEX_SQLITE_HOME;
    if (Object.hasOwn(profile.env || {}, "CODEX_HOME") &&
        (typeof ownHome !== "string" || !path.isAbsolute(ownHome))) {
      throw new Error(`${id} has an invalid CODEX_HOME; configure an absolute path first.`);
    }
    if (Object.hasOwn(profile.env || {}, "CODEX_SQLITE_HOME") &&
        (typeof ownSqliteHome !== "string" || !path.isAbsolute(ownSqliteHome))) {
      throw new Error(`${id} has an invalid CODEX_SQLITE_HOME; configure an absolute path first.`);
    }
    if (ownHome && sameFilesystemPath(ownHome, subscriptionHome)) {
      throw new Error(`${id} already uses ${subscriptionHome}; choose a separate subscription home.`);
    }
    if (ownHome && [appHome, appSqliteHome].some((other) => sameFilesystemPath(ownHome, other))) {
      throw new Error(`${id} still uses a Codex app home; choose a separate provider home before isolating history.`);
    }
    if (ownSqliteHome && [appHome, appSqliteHome, subscriptionHome]
      .some((other) => sameFilesystemPath(ownSqliteHome, other))) {
      throw new Error(`${id} points CODEX_SQLITE_HOME at another account's history; choose a separate SQLite home.`);
    }
    if (ownHome) {
      const effectiveSqliteHome = configuredSqliteHome(ownHome) || ownSqliteHome || ownHome;
      if ([appHome, appSqliteHome, subscriptionHome].some((other) => sameFilesystemPath(effectiveSqliteHome, other))) {
        throw new Error(`${id} config.toml routes SQLite into another account's history; choose a separate sqlite_home.`);
      }
    }
    if (ownHome && !ownSqliteHome) {
      derivedUpdates[id] = { ...profile, env: { ...profile.env, CODEX_SQLITE_HOME: ownHome } };
    }
  }
  const authFile = path.join(subscriptionHome, "auth.json");
  const mode = authMode(subscriptionHome);
  if (existsSync(authFile) && mode !== "chatgpt") {
    throw new Error(`${subscriptionHome} contains another or unreadable login; it will not be overwritten.`);
  }
  const subscriptionConfig = path.join(subscriptionHome, "config.toml");
  if (existsSync(subscriptionConfig) && /^\s*forced_login_method\s*=\s*["']api["']/m.test(readFileSync(subscriptionConfig, "utf8"))) {
    throw new Error(`${subscriptionHome} is configured for API login; it will not be overwritten.`);
  }
  await ensureCodexCli(codex, installCodex);
  let status = await codex(["login", "status"], { home: subscriptionHome }).catch(() => null);
  const signedIn = (result) => /ChatGPT/i.test(`${result?.out || ""} ${result?.err || ""}`);
  if (!signedIn(status)) {
    if (/API key/i.test(`${status?.out || ""} ${status?.err || ""}`)) {
      throw new Error(`${subscriptionHome} uses an API-key login; it will not be overwritten.`);
    }
    if (!interactive) throw new Error("Separate Codex subscription login needs an interactive terminal; rerun setup there.");
    mkdirSync(subscriptionHome, { recursive: true });
    await codex(["login"], { home: subscriptionHome, interactive: true });
    status = await codex(["login", "status"], { home: subscriptionHome });
    if (!signedIn(status)) throw new Error("Separate Codex home did not finish ChatGPT login.");
  }
  mkdirSync(subscriptionHome, { recursive: true });
  seedSubscriptionContextSettings(path.join(userHome, ".codex"), subscriptionHome);
  const nextCodex = {
    ...oldCodex,
    label: oldCodex.label || "Codex (Subscription)",
    env: { ...(oldCodex.env || {}), CODEX_HOME: subscriptionHome, CODEX_SQLITE_HOME: subscriptionHome },
  };
  const nextProviders = { ...providers, codex: nextCodex, ...derivedUpdates };
  if (JSON.stringify(providers) !== JSON.stringify(nextProviders)) {
    const backup = backupPaseoConfig(paseoHome);
    config.agents ||= {};
    config.agents.providers = nextProviders;
    writeFileSync(configFile, JSON.stringify(config, null, 2) + "\n");
    try {
      const applied = parseJsonObject(await reload());
      if (!applied?.appliedPaths?.includes("agents.providers")) {
        throw new Error("Paseo did not apply agents.providers");
      }
    } catch (error) {
      copyFileSync(path.join(backup, "config.json"), configFile);
      let restoreError = "";
      try { await reload(); } catch (restoreFailure) { restoreError = `; rollback reload failed: ${restoreFailure.message}`; }
      throw new Error(`${error.message}; previous Paseo config restored from ${backup}${restoreError}`, { cause: error });
    }
    console.log(say(`Paseo 구독 Codex 홈을 분리했습니다. 이전 설정: ${backup}`,
      `Paseo subscription Codex now has its own home. Previous config: ${backup}`));
  }
  return subscriptionHome;
}

async function configureCodexAccounts(rl, subscriptionHome = path.join(homedir(), ".codex"), isolateSqlite = false) {
  const answer = (await rl.question(say("Codex 계정이 두 개입니까? ChatGPT 구독 + API 키 [y/N]: ",
    "Do you use two Codex accounts, ChatGPT subscription plus API key? [y/N]: "))).trim().toLowerCase();
  if (!["y", "yes", "예", "네"].includes(answer)) return null;

  await ensureCodexCli();
  let subscription = await runCodex(["login", "status"], { home: subscriptionHome }).catch(() => ({ out: "", err: "" }));
  const loginText = () => `${subscription.out} ${subscription.err}`;
  if (!/ChatGPT/i.test(loginText())) {
    if (/API key/i.test(loginText())) {
      throw new Error(say("기본 Codex 홈이 API 키로 로그인돼 있습니다. ChatGPT 로그인으로 바꾼 뒤 다시 실행하세요.",
        "The default Codex home is signed in with an API key. Switch it to ChatGPT login, then rerun setup."));
    }
    console.log(say("기본 Codex 계정의 ChatGPT 브라우저 로그인을 시작합니다.",
      "Starting browser sign-in for the default Codex ChatGPT account."));
    await runCodex(["login"], { home: subscriptionHome, interactive: true });
    subscription = await runCodex(["login", "status"], { home: subscriptionHome });
    if (!/ChatGPT/i.test(loginText())) throw new Error("Default Codex login is not ChatGPT.");
  }

  const config = readPaseoConfig();
  const providers = config.agents?.providers || {};
  const existing = Object.entries(providers).find(([, profile]) =>
    profile?.extends === "codex" && typeof profile.env?.CODEX_HOME === "string" &&
    authMode(profile.env.CODEX_HOME) === "apikey");
  let id = "codex-api";
  let home = path.join(homedir(), ".codex-api");
  if (existing) {
    const useExisting = (await rl.question(say(`기존 API 프로필 ${existing[0]}을(를) 사용할까요? [Y/n]: `,
      `Use existing API profile ${existing[0]}? [Y/n]: `))).trim().toLowerCase();
    if (!["n", "no", "아니요"].includes(useExisting)) {
      id = existing[0];
      home = existing[1].env.CODEX_HOME;
    }
  }
  if (providers[id] && providers[id].env?.CODEX_HOME &&
      path.resolve(providers[id].env.CODEX_HOME) !== path.resolve(home)) {
    throw new Error(`Provider ${id} already points to another CODEX_HOME; change its ID or use that profile.`);
  }
  if (authMode(home) && authMode(home) !== "apikey") {
    throw new Error(`${home} contains another login method; choose an unused API home.`);
  }
  ensureApiHomeConfig(home);
  if (authMode(home) !== "apikey") {
    let key = await rl.secret(say("OpenAI API 키 입력 (화면에 표시되지 않음): ",
      "Enter OpenAI API key (hidden): "));
    if (!key) throw new Error(say("API 키를 입력하지 않았습니다.", "No API key was entered."));
    try {
      await runCodex(["login", "--with-api-key"], { home, key });
    } finally {
      key = null;
    }
    if (authMode(home) !== "apikey") throw new Error("Codex did not save an API-key login in the separate home.");
  }

  const require = createRequire(path.join(PLUGIN, "package.json"));
  const { createPaseoClient } = await import(pathToFileURL(require.resolve("@getpaseo/client")).href);
  const client = createPaseoClient({ url: "ws://127.0.0.1:6767/ws" });
  await client.connect();
  let available;
  try {
    available = (await client.providers.listModels("codex")).models || [];
  } finally {
    await client.close();
  }
  const extra = (await rl.question(say("추가로 확인할 API 모델 ID (선택, 쉼표 구분) [없음]: ",
    "Additional API model IDs to verify (optional, comma-separated) [none]: "))).trim();
  const extraIds = extra.split(",").map((part) => part.trim()).filter(Boolean);
  for (const modelId of extraIds) {
    if (!available.some((model) => model.id === modelId)) {
      throw new Error(`Unknown model ID: ${modelId}. Codex currently lists: ${available.map((model) => model.id).join(", ")}`);
    }
  }
  const prior = providers[id]?.models || [];
  const apiAuth = JSON.parse(readFileSync(path.join(home, "auth.json"), "utf8"));
  if (!["apikey", "api"].includes(apiAuth.auth_mode) || typeof apiAuth.OPENAI_API_KEY !== "string" || !apiAuth.OPENAI_API_KEY) {
    throw new Error("The separate Codex home has no readable API-key login; no model list was changed.");
  }
  const results = await verifyApiModels(apiAuth.OPENAI_API_KEY, available, prior, extraIds);
  const ids = results.filter((result) => result.works).map((result) => result.id);
  for (const { id: modelId, works } of results) console.log(say(`${modelId}: API ${works ? "사용 가능" : "접근 불가"}`,
    `${modelId}: API ${works ? "available" : "not accessible"}`));
  if (!ids.length) throw new Error(say("API 키로 확인된 모델이 없습니다. 키·프로젝트 권한·결제를 확인하세요.",
    "No model was verified for this API key. Check its project access and billing."));
  const models = ids.map((modelId) => available.find((model) => model.id === modelId));
  const next = apiProfile(home, models, providers[id], isolateSqlite);
  const subscriptionProfile = { ...(providers.codex || {}), label: "Codex (Subscription)" };
  if (JSON.stringify(providers[id]) !== JSON.stringify(next) ||
      JSON.stringify(providers.codex) !== JSON.stringify(subscriptionProfile)) {
    const backup = backupPaseoConfig();
    config.agents ||= {};
    config.agents.providers ||= {};
    config.agents.providers.codex = subscriptionProfile;
    config.agents.providers[id] = next;
    writeFileSync(path.join(PASEO_HOME, "config.json"), JSON.stringify(config, null, 2) + "\n");
    console.log(say(`Paseo 설정을 저장했습니다. 이전 파일: ${backup}`, `Paseo profile saved. Previous file: ${backup}`));
  }
  // A new login also needs provider rediscovery when the config itself was already correct.
  await paseo(["reload", "--json"]);
  for (let attempt = 0; attempt < 40; attempt++) {
    const rows = parseJsonArray(await paseo(["provider", "models", id, "--json"])) || [];
    if (rows.length === ids.length && rows.every((row) => ids.includes(row.id))) {
      console.log(say(`API 프로필 ${id}: ${ids.join(", ")}`, `API profile ${id}: ${ids.join(", ")}`));
      return id;
    }
    await sleep(500);
  }
  throw new Error(`${id} did not publish the selected model list after Paseo reload.`);
}

async function installPlugin(rl) {
  if (!pluginSwitchEnabled()) {
    console.log("\nPlugins are trusted, unsandboxed code. Backend plugin code can access your daemon machine, including files, processes, credentials, and network services. Client plugin code runs inside the Paseo app.");
    console.log(say("플러그인은 별도 격리 없이 실행되며 이 컴퓨터의 파일·프로세스·자격 증명·네트워크에 접근할 수 있습니다.",
      "The plugin is unsandboxed and can access this computer's files, processes, credentials, and network."));
    if (!rl) {
      console.log(say("플러그인 설치는 보류했습니다. 대화형 터미널에서 다시 실행하세요.",
        "Plugin installation is pending. Rerun in an interactive terminal."));
      return false;
    }
    const answer = (await rl.question(say("이 Paseo 데몬에서 플러그인을 켤까요? [y/N]: ",
      "May I enable plugins on this Paseo daemon? [y/N]: "))).trim().toLowerCase();
    if (!["y", "yes", "예", "네"].includes(answer)) return false;
    const config = readPaseoConfig();
    const backup = backupPaseoConfig();
    config.pluginsEnabled = true;
    writeFileSync(path.join(PASEO_HOME, "config.json"), JSON.stringify(config, null, 2) + "\n");
    const applied = parseJsonObject(await paseo(["reload", "--json"]));
    if (!applied?.appliedPaths?.includes("pluginsEnabled")) {
      throw new Error("Paseo did not apply pluginsEnabled; inspect `paseo plugin ls`.");
    }
    console.log(say(`플러그인 활성화 완료. 이전 설정: ${backup}`, `Plugins enabled. Previous config: ${backup}`));
  }
  const items = parseJsonArray(await paseo(["plugin", "ls", "--json"])) || [];
  const existing = items.find((item) => item.id === "committee-plugin");
  if (existing) {
    if (path.resolve(existing.path).toLowerCase() !== path.resolve(PLUGIN).toLowerCase()) {
      throw new Error(`committee-plugin is installed from another path: ${existing.path}`);
    }
    if (existing.enabled === false) {
      if (!rl) return false;
      const answer = (await rl.question(say("꺼져 있는 committee-plugin을 켤까요? [y/N]: ",
        "Enable the disabled committee-plugin? [y/N]: "))).trim().toLowerCase();
      if (!["y", "yes", "예", "네"].includes(answer)) return false;
      await paseo(["plugin", "enable", "committee-plugin", "--json"]);
    } else {
      await paseo(["plugin", "reload", "committee-plugin", "--json"]);
    }
    console.log(say("committee-plugin을 갱신했습니다.", "Reloaded committee-plugin."));
  } else {
    await paseo(["plugin", "install", PLUGIN, "--json"]);
    console.log(say("committee-plugin을 설치했습니다.", "Installed committee-plugin."));
  }
  const current = (parseJsonArray(await paseo(["plugin", "ls", "--json"])) || [])
    .find((item) => item.id === "committee-plugin");
  if (current?.status !== "running") throw new Error("committee-plugin is not running; inspect `paseo plugin logs committee-plugin`.");
  console.log(say("Paseo UI 준비 완료: 사이드바에서 Committee를 여세요.",
    "Paseo UI is ready: open Committee in the sidebar."));
  return true;
}

async function main(argv = process.argv.slice(2)) {
  const options = optionsFrom(argv);
  if (options.help) {
    console.log("Usage: node machinery/setup.mjs [--lang ko|en] [--modules committee,orchestration,loop] [--reconfigure] [--configure-only] [--frozen-deps] [--isolate-codex-history] [--skip-plugin] [--check] [--home DIR]");
    console.log("Default: loop. Existing ~/.committee settings are kept unless --reconfigure is passed.");
    return;
  }
  if (options.lang) language = options.lang;
  else if (process.stdin.isTTY) {
    const languagePrompt = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = (await languagePrompt.question("언어 / Language: 1) 한국어  2) English [1]: ")).trim().toLowerCase();
      language = answer === "2" || answer === "en" ? "en" : "ko";
    } finally {
      languagePrompt.close();
    }
  }
  if (process.env.PASEO_HOST) {
    throw new Error(say("이 설치기는 로컬 Paseo만 설정합니다. 다른 호스트로 향하는 PASEO_HOST를 제거한 뒤 다시 실행하세요.",
      "Guided setup configures the local Paseo only. Unset PASEO_HOST before running it."));
  }
  if (options.home && !options.skipPlugin && !options.check && !options.configureOnly) {
    throw new Error("--home is for isolated installs; combine it with --skip-plugin.");
  }
  if (options.home && options.isolateCodexHistory) {
    throw new Error("--isolate-codex-history configures the local Paseo login and cannot be combined with --home.");
  }
  if (!options.home && process.env.COMMITTEE_HOME &&
      path.resolve(process.env.COMMITTEE_HOME) !== path.resolve(path.join(homedir(), ".committee"))) {
    throw new Error("Guided setup cannot pair a custom COMMITTEE_HOME with the default skill install; use --home for an isolated install or follow SETUP.ko.md manually.");
  }
  if (options.home) COMMITTEE = path.join(options.home, ".committee");
  if (Number(process.versions.node.split(".")[0]) < 24) throw new Error("Node.js 24 or newer is required for the plugin tests.");
  const ready = await daemonReady(!options.check);
  if (!ready) console.log(say("Paseo 데몬이 꺼져 있습니다. `paseo start`를 실행하세요.",
    "Paseo daemon is stopped; run `paseo start` before setup."));
  if (!options.skipPlugin && !options.configureOnly) {
    const version = parseJsonObject(await paseo(["daemon", "status", "--json"]))?.daemonVersion;
    if (!paseoPluginSupported(version)) throw new Error(say(
      `플러그인 UI에는 Paseo 0.9.1 이상이 필요합니다 (감지: ${version || "알 수 없음"}). Paseo를 업데이트하거나 Runner만 설치하려면 --skip-plugin을 사용하세요.`,
      `The plugin UI requires Paseo 0.9.1 or newer (detected: ${version || "unknown"}). Update Paseo, or use --skip-plugin to install only the runners.`,
    ));
  }
  console.log(say(`설치 모듈: ${[...options.modules].join(", ")}`, `Modules: ${[...options.modules].join(", ")}`));
  const installArgs = [path.join(REPO, "machinery", "install.mjs"), "--modules", options.rawModules, "--no-configs",
    ...(options.home ? ["--home", options.home] : [])];
  if (options.check) {
    await runCommand(process.execPath, [installArgs[0], "--check", ...installArgs.slice(1)]);
    console.log(say(`플러그인 스위치: ${pluginSwitchEnabled() ? "켜짐" : "꺼짐"}`,
      `Plugin switch: ${pluginSwitchEnabled() ? "on" : "off"}`));
    return;
  }

  if (!options.configureOnly) {
    const verifyBuild = async () => {
      await runNpm(["audit", "--audit-level=high", "--prefix", PLUGIN]);
      await runNpm(["run", "typecheck", "--prefix", PLUGIN]);
      await runCommand(process.execPath, [path.join(REPO, "machinery", "committee", "tests", "run-all.mjs")]);
    };
    await runNpm(["ci", "--prefix", PLUGIN]);
    if (options.frozenDeps) {
      await verifyBuild();
    } else {
      try {
        // Keep the shared checkout clean: refresh installed packages within package.json's ranges
        // without replacing the committed lockfile that `npm ci` uses on the next machine.
        await runNpm(["update", "--no-save", "--package-lock=false", "--prefix", PLUGIN]);
        await verifyBuild();
      } catch (error) {
        console.error(say(`의존성 갱신 검사 실패 (${error.message}). 검증된 잠금 파일 버전으로 복원합니다.`,
          `Dependency update failed checks (${error.message}); restoring tested lockfile versions.`));
        await runNpm(["ci", "--prefix", PLUGIN]);
        await verifyBuild();
        console.log(say("검증된 잠금 파일 버전으로 계속합니다.", "Continuing with the tested lockfile versions."));
      }
    }
  }

  const rl = process.stdin.isTTY ? new PromptSession() : null;
  const pending = [];
  try {
    const isolatedSubscriptionHome = options.isolateCodexHistory
      ? await configureIsolatedCodexHome({ interactive: Boolean(rl) }) : null;
    const current = existingSettings(options.modules);
    const names = options.reconfigure ? current.names : current.names.filter((name) => !current.present.includes(name));
    if (!names.length) {
      console.log(say("기존 역할 설정을 유지합니다. 다시 고르려면 --reconfigure를 사용하세요.",
        "Existing local role settings kept. Use --reconfigure to choose new profiles."));
    } else if (!rl) {
      console.log(say(`역할 설정에는 대화형 터미널이 필요합니다. Committee UI 또는 터미널에서 ${names.join(", ")}.json을 설정하세요.`,
        `Role setup needs a terminal. Open the Committee UI or rerun interactively to fill ${names.join(", ")}.json.`));
      pending.push("role settings");
    } else {
      const apiProviderId = await configureCodexAccounts(rl,
        isolatedSubscriptionHome || path.join(homedir(), ".codex"), options.isolateCodexHistory);
      let providerRows = [];
      for (let attempt = 0; attempt < 40; attempt++) {
        providerRows = parseJsonArray(await paseo(["provider", "ls", "--json"])) || [];
        if (providerRows.every((row) => row.status !== "loading") &&
            (!apiProviderId || providerRows.some((row) => row.provider === apiProviderId && row.status === "available"))) break;
        await sleep(500);
      }
      const rows = providerRows.filter((row) => row.status === "available" && row.enabled !== "Disabled");
      const providerConfig = JSON.parse(readFileSync(path.join(PASEO_HOME, "config.json"), "utf8"))?.agents?.providers || {};
      const safeRows = rows.filter((row) => {
        const profile = providerConfig[row.provider];
        if (profile?.extends === "codex" && !Array.isArray(profile.models)) {
          console.log(say(`${row.label} 건너뜀: 먼저 Paseo 설정에 허용 모델을 입력하세요 (SETUP.ko.md 5단계).`,
            `Skipping ${row.label}: set its allowed models in Paseo config first (SETUP.ko.md, step 5).`));
          return false;
        }
        return true;
      });
      const primaryRow = await pick(say("주 제공자 (C1, 구현·검토·Arbiter)",
        "Primary provider (C1, implementer, reviewer, arbiter)"), safeRows.map((row) => ({ ...row, id: row.provider })), rl);
      const secondaryRow = await pick(say("두 번째 세션의 제공자 (C2와 Cross-review; 같은 제공자·모델 가능)",
        "Second session provider (C2 and cross-review; same provider/model is allowed)"),
        safeRows.map((row) => ({ ...row, id: row.provider })), rl, safeRows.length === 1 ? 0 : -1);
      if (providerFamily(primaryRow.provider) === providerFamily(secondaryRow.provider)) {
        console.log(say("두 Committee 좌석이 같은 제공자 계열을 사용하므로 의견의 독립성이 줄어듭니다.",
          "Both Committee seats use one provider family; their opinions will be less independent."));
      }
      const require = createRequire(path.join(PLUGIN, "package.json"));
      const { createPaseoClient } = await import(pathToFileURL(require.resolve("@getpaseo/client")).href);
      const client = createPaseoClient({ url: "ws://127.0.0.1:6767/ws" });
      await client.connect();
      let primary, independent;
      try {
        primary = await pickProfile(primaryRow, client, rl);
        independent = await pickProfile(secondaryRow, client, rl);
      } finally {
        await client.close();
      }
      console.log(`\n${say("주 제공자", "Primary")}: ${primary.provider}/${primary.model} · ${primary.thinking || "default"} · ${primary.mode}`);
      console.log(`${say("두 번째 세션", "Second session")}: ${independent.provider}/${independent.model} · ${independent.thinking || "default"} · ${independent.mode}`);
      const answer = (await rl.question(say(`${COMMITTEE}에 ${names.join(", ")}.json을 저장할까요? [y/N] `,
        `Save ${names.join(", ")}.json under ${COMMITTEE}? [y/N] `))).trim().toLowerCase();
      if (answer === "y" || answer === "yes") {
        const docs = buildSettings(primary, independent, options.modules, current.docs);
        writeSettings(docs, names, options.reconfigure);
      } else {
        console.log(say("역할 설정은 변경하지 않았습니다.", "Role settings were not changed."));
        pending.push("role settings");
      }
    }
    // Account setup may have created another CODEX_HOME; install after it so that home receives the
    // same skills as the built-in Codex home.
    await runCommand(process.execPath, installArgs);
    // Every launch imports Paseo internals from app.asar; a Paseo update that moved them would
    // otherwise surface only when the first chain stage fails.
    const bridge = await checkFastBridge();
    if (bridge.ok) console.log(say("Paseo 실행 브리지: 정상", "Paseo launch bridge: ok"));
    else {
      console.error(say(`경고: Paseo 실행 브리지 검사 실패 (${bridge.reason}): ${bridge.message}`,
        `Warning: Paseo launch bridge check failed (${bridge.reason}): ${bridge.message}`));
      pending.push("Paseo launch bridge");
    }
    if (!options.skipPlugin && !options.configureOnly && !(await installPlugin(rl))) pending.push("Paseo plugin");
  } finally {
    rl?.close();
  }
  console.log(pending.length
    ? say(`코드 설치 완료. 첫 실행 전에 ${pending.join(", ")} 설정을 마치세요 (SETUP.ko.md).`,
      `Code installed; finish ${pending.join(" and ")} before the first chain (see SETUP.ko.md).`)
    : say("설정 완료. 첫 실행 전에 Paseo의 Committee 화면에서 각 역할을 확인하세요.",
      "Setup finished. Open Committee in Paseo to review every role before the first chain."));
}

// Node resolves symlinks in import.meta.url but not in argv[1]; macOS's /tmp and /var are symlinks.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    console.error(`${say("설치 실패", "Setup failed")}: ${error.message}`);
    process.exitCode = 1;
  });
}
