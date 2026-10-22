// The plugin settings have a small Node-compatible server surface, so this suite exercises the
// real TypeScript implementation directly instead of copying its file format rules into a fixture.

import { stripTypeScriptTypes } from "node:module";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, "../../../committee-plugin/server/committee.ts");
const CLIENT = path.resolve(HERE, "../../../committee-plugin/client/main.tsx");

// The plugin has no deployed copy: Paseo runs it straight from the repository directory, so a
// deployed test tree (~/.committee/tests) has no sibling committee-plugin/ to exercise. Skip in
// that layout the same way the runner suite skips its plugin-vector checks, rather than crashing
// on a path that is only ever present beside DEPLOY.md.
if (!existsSync(SERVER) || !existsSync(CLIENT)) {
  console.log("SKIP  plugin settings checks (no committee-plugin source in deployed layout)");
  process.exit(0);
}

let failures = 0;
const check = (ok, label, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "OK  " : "FAIL"}  ${label}${detail ? `  ??${detail}` : ""}`);
};

const eq = (actual, expected, label) =>
  check(Object.is(actual, expected), label, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);

const has = (value, part, label) => check(String(value).includes(part), label, `missing ${JSON.stringify(part)} in ${JSON.stringify(value)}`);

const previousHome = process.env.COMMITTEE_HOME;
const previousPaseoHome = process.env.PASEO_HOME;
const home = mkdtempSync(path.join(os.tmpdir(), "committee-plugin-settings-"));
process.env.COMMITTEE_HOME = home;
const paseoHome = path.join(home, "paseo");
mkdirSync(paseoHome);
process.env.PASEO_HOME = paseoHome;

const { fastCapabilityFromResponse, grillPreflightPrompt, readProviderCapabilitiesImpl, readProviderOptionsImpl, readSettingsImpl, startLoopImpl, writeCrossReviewImpl, writeHandoffsImpl, writeMaxRoundsImpl, writeSettingsImpl, writeWorkflowSkillsImpl } = await import(
  pathToFileURL(SERVER).href,
);

function writeJson(name, value) {
  writeFileSync(path.join(home, `${name}.json`), JSON.stringify(value, null, 2) + "\n");
}

function readJson(name) {
  return JSON.parse(readFileSync(path.join(home, `${name}.json`), "utf8"));
}

function slotInput(key, fast) {
  return { key, provider: "claude", model: "opus", thinking: "high", mode: "acceptEdits", fast };
}

try {
  writeFileSync(path.join(paseoHome, "config.json"), JSON.stringify({ agents: { providers: {
    "codex-sub": { extends: "codex", label: "Codex (API)" },
  } } }));
  const baseModel = { id: "gpt-6-astra", label: "GPT-6-Astra", thinkingOptions: [] };
  const apiModel = { id: "gpt-5.6-luna", label: "GPT-5.6-Luna", thinkingOptions: [{ id: "max", label: "Maximum" }] };
  const snapshot = { entries: [{
    provider: "codex", label: "Codex", status: "ready", models: [baseModel],
    defaultModeId: "auto-review",
    modes: [{ id: "auto-review", label: "Auto Review", isDefault: true }, { id: "full-access", label: "Full Access" }],
  }, {
    provider: "claude", label: "Claude", status: "ready", models: [baseModel],
    modes: [{ id: "default", label: "Default", isDefault: true }, { id: "bypassPermissions", label: "Full Access" }],
  }, {
    provider: "copilot", label: "Copilot", status: "ready", models: [baseModel],
    modes: [{ id: "standard", label: "Standard", isDefault: true }],
  }] };
  const catalog = await readProviderOptionsImpl({ providers: {
    waitForReady: async () => snapshot,
    listModels: async (id) => {
      eq(id, "codex-sub", "custom model lookup uses the custom provider id");
      return { models: [apiModel] };
    },
  } });
  const api = catalog.providers.find((p) => p.id === "codex-sub");
  eq(api?.label, "Codex (API)", "custom profile keeps its own label");
  eq(JSON.stringify(api?.models.map((m) => m.id)), JSON.stringify(["gpt-5.6-luna"]),
    "custom profile offers only its own models");
  eq(api?.models[0]?.thinking[0]?.id, "max", "custom model keeps its reasoning choices");
  eq(catalog.providers.find((p) => p.id === "codex")?.models[0]?.id, "gpt-6-astra",
    "base provider keeps its separate catalog");
  eq(catalog.providers.find((p) => p.id === "codex")?.defaultModeId, "full-access",
    "Codex prefers offered Full Access over Paseo's auto-review default");
  eq(api?.defaultModeId, "full-access", "custom Codex profile inherits Full Access selection");
  eq(catalog.providers.find((p) => p.id === "claude")?.defaultModeId, "bypassPermissions",
    "Claude prefers its noninteractive permission mode");
  eq(catalog.providers.find((p) => p.id === "copilot")?.defaultModeId, "standard",
    "other providers keep Paseo's offered default");
  const explicitCustom = await readProviderOptionsImpl({ providers: {
    waitForReady: async () => ({ entries: [...snapshot.entries, {
      provider: "codex-sub", label: "codex-sub", status: "ready", models: [apiModel],
      defaultModeId: "auto-review", modes: snapshot.entries[0].modes,
    }] }),
  } });
  eq(explicitCustom.providers.find((p) => p.id === "codex-sub")?.defaultModeId, "full-access",
    "custom Codex snapshot entry also prefers offered Full Access");
  const failedCatalog = await readProviderOptionsImpl({ providers: {
    waitForReady: async () => snapshot,
    listModels: async () => { throw new Error("profile catalog unavailable"); },
  } });
  const failedApi = failedCatalog.providers.find((p) => p.id === "codex-sub");
  eq(failedApi?.models.length, 0, "a failed profile lookup never offers base models");
  eq(failedApi?.status, "error", "a failed profile lookup is visible as an error");

  writeJson("seats", {
    c1: { provider: "claude", model: "opus", thinking: "high", mode: "acceptEdits", fast: "false" },
    c2: { provider: "codex", model: "luna", thinking: "medium", mode: "auto", fast: true },
  });
  writeJson("roles", {
    reviewer: {
      provider: "claude",
      model: "opus",
      thinking: "high",
      mode: "acceptEdits",
      independentProvider: "codex",
      independentModel: "luna",
      independentThinking: "medium",
      independentMode: "auto",
      independentFast: "false",
    },
  });
  writeJson("loop", {
    arbiter: { provider: "claude", model: "opus", thinking: "high", mode: "acceptEdits" },
    orchestrator: { provider: "codex", model: "luna", thinking: "medium", mode: "auto" },
  });

  eq(readSettingsImpl().workflowSkills.committee.grillMe, false, "absent Committee skill preference defaults off");
  eq(readSettingsImpl().workflowSkills.committee.iHaveAdhd, false, "absent i-have-adhd preference defaults off");
  eq(writeWorkflowSkillsImpl({ workflow: "committee", grillMe: true, ponytail: true, iHaveAdhd: true }).ok, true,
    "Committee skill preferences save");
  eq(writeWorkflowSkillsImpl({ workflow: "orchestration", grillMe: true, ponytail: true, iHaveAdhd: true }).ok, true,
    "Orchestration skill preferences save independently");
  eq(writeWorkflowSkillsImpl({ workflow: "loop", grillMe: true, ponytail: true, iHaveAdhd: true }).ok, true,
    "Loop skill preferences save independently");
  const skillDoc = readJson("loop");
  eq(skillDoc.arbiter.model, "opus", "skill preference save preserves the Arbiter model");
  eq(skillDoc.orchestrator.model, "luna", "skill preference save preserves the Orchestrator model");
  eq(skillDoc.workflowSkills.committee.ponytail, false, "Committee Ponytail is forced off on write");
  eq(skillDoc.workflowSkills.orchestration.grillMe, false, "Orchestration Grill-me is forced off on write");
  eq(readSettingsImpl().workflowSkills.committee.iHaveAdhd, true, "saved Committee i-have-adhd reads back");
  eq(readSettingsImpl().workflowSkills.orchestration.iHaveAdhd, true, "saved Orchestration i-have-adhd reads back");
  eq(readSettingsImpl().workflowSkills.orchestration.ponytail, true, "saved Orchestration preference reads back");
  skillDoc.workflowSkills.orchestration.grillMe = true;
  writeJson("loop", skillDoc);
  eq(readSettingsImpl().workflowSkills.orchestration.grillMe, false, "legacy Orchestration Grill-me is ignored on read");
  skillDoc.workflowSkills.orchestration.grillMe = "true";
  writeJson("loop", skillDoc);
  eq(readSettingsImpl().workflowSkills.orchestration.grillMe, false, "malformed legacy Orchestration Grill-me remains off");
  check(!String(readSettingsImpl().error).includes("workflowSkills.orchestration.grillMe"),
    "malformed legacy Orchestration Grill-me does not add a settings error");
  skillDoc.workflowSkills.orchestration.grillMe = false;
  writeJson("loop", skillDoc);
  eq(readSettingsImpl().workflowSkills.loop.grillMe, true, "saved Loop preference reads back");
  eq(readSettingsImpl().workflowSkills.loop.iHaveAdhd, true, "saved Loop i-have-adhd reads back");
  eq(writeWorkflowSkillsImpl({ workflow: "loop", grillMe: "yes", ponytail: false, iHaveAdhd: false }).ok, false,
    "non-boolean skill preference is refused");
  eq(readJson("loop").workflowSkills.loop.grillMe, true, "refused preference does not change the file");
  eq(writeWorkflowSkillsImpl({ workflow: "loop", grillMe: true, ponytail: false, iHaveAdhd: "yes" }).ok, false,
    "non-boolean i-have-adhd preference is refused");
  skillDoc.workflowSkills.committee.ponytail = true;
  writeJson("loop", skillDoc);
  eq(readSettingsImpl().workflowSkills.committee.ponytail, false, "legacy Committee Ponytail is ignored on read");
  skillDoc.workflowSkills.committee.grillMe = "true";
  writeJson("loop", skillDoc);
  eq(readSettingsImpl().workflowSkills.committee.grillMe, false, "malformed stored preference reads as off");
  has(readSettingsImpl().error, "workflowSkills.committee.grillMe", "malformed stored preference is named");
  skillDoc.workflowSkills.committee.grillMe = true;
  writeJson("loop", skillDoc);
  skillDoc.workflowSkills.committee.iHaveAdhd = "true";
  writeJson("loop", skillDoc);
  eq(readSettingsImpl().workflowSkills.committee.iHaveAdhd, false, "malformed i-have-adhd reads as off");
  has(readSettingsImpl().error, "workflowSkills.committee.iHaveAdhd", "malformed i-have-adhd is named");
  skillDoc.workflowSkills.committee.iHaveAdhd = true;
  writeJson("loop", skillDoc);

  const malformed = readSettingsImpl();
  const c1 = malformed.slots.find((slot) => slot.key === "c1");
  const independent = malformed.slots.find((slot) => slot.key === "reviewer.independent");
  eq(malformed.slots.find((slot) => slot.key === "c2")?.mode, "auto",
    "provider picker default does not rewrite an existing saved mode");
  eq(c1?.fast, false, 'string "false" never reads as Fast on');
  eq(independent?.fast, false, "non-boolean independentFast reads as off");
  has(malformed.error, "seats.json", "non-boolean error names its file");
  has(malformed.error, "c1", "non-boolean error names its slot");
  has(malformed.error, "fast", "non-boolean error names its key");
  has(malformed.error, "roles.json", "independent non-boolean error names its file");
  has(malformed.error, "reviewer.independent", "independent non-boolean error names its slot");
  has(malformed.error, "independentFast", "independent non-boolean error names its key");

  const on = writeSettingsImpl(slotInput("c1", true));
  eq(on.ok, true, "write Fast on succeeds");
  eq(readJson("seats").c1.fast, true, "write Fast on stores a boolean true");

  const off = writeSettingsImpl(slotInput("c1", false));
  eq(off.ok, true, "write Fast off succeeds");
  check(!Object.prototype.hasOwnProperty.call(readJson("seats").c1, "fast"), "write Fast off deletes the key");

  eq(readSettingsImpl().crossReview, true, "cross-review reads on by default");
  eq(writeCrossReviewImpl({ enabled: false }).ok, true, "cross-review can be switched off");
  eq(readJson("roles").reviewer.independentEnabled, false, "off is stored as an explicit false");
  eq(readSettingsImpl().crossReview, false, "the settings read reports it off");
  eq(writeCrossReviewImpl({ enabled: true }).ok, true, "cross-review can be switched back on");
  check(!Object.prototype.hasOwnProperty.call(readJson("roles").reviewer, "independentEnabled"), "on removes the key, the default");

  eq(readSettingsImpl().handoffs, 5, "review handoffs read 5 by default");
  eq(writeHandoffsImpl({ handoffs: 10 }).ok, true, "the handoff cap can be raised to 10");
  eq(readJson("roles").reviewer.handoffs, 10, "it is stored in roles.json");
  eq(readSettingsImpl().handoffs, 10, "and read back");
  for (const handoffs of [0, 11, 2.5]) eq(writeHandoffsImpl({ handoffs }).ok, false, `a cap of ${handoffs} is refused`);
  eq(readJson("roles").reviewer.handoffs, 10, "a refused cap leaves the stored one");
  eq(writeHandoffsImpl({ handoffs: 5 }).ok, true, "the handoff cap can be set back to 5");

  const loopSlot = (mode) => ({ key: "orchestrator", provider: "codex", model: "luna", thinking: "high", mode, fast: false });
  const prompting = writeSettingsImpl(loopSlot("auto"));
  eq(prompting.ok, false, "a loop stage refuses a mode that can prompt");
  has(prompting.error, "full-access", "the refusal names the accepted mode");
  eq(writeSettingsImpl(loopSlot("full-access")).ok, true, "a loop stage accepts its noninteractive mode");

  const independentOn = writeSettingsImpl({
    key: "reviewer.independent",
    provider: "codex",
    model: "luna",
    thinking: "medium",
    mode: "auto",
    fast: true,
  });
  eq(independentOn.ok, true, "independent reviewer write succeeds");
  eq(readJson("roles").reviewer.independentFast, true, "independent Fast lands on the reviewer object");
  const independentOff = writeSettingsImpl({
    key: "reviewer.independent",
    provider: "codex",
    model: "luna",
    thinking: "medium",
    mode: "auto",
    fast: false,
  });
  eq(independentOff.ok, true, "independent reviewer Fast off succeeds");
  check(
    !Object.prototype.hasOwnProperty.call(readJson("roles").reviewer, "independentFast"),
    "independent Fast off deletes independentFast",
  );

  // The round cap is a top-level key beside the seats. A seat-card save is a read-modify-write of
  // the whole document, so the key has to survive it — a save that serialised only the two seats
  // would silently drop the operator's cap — and the cap's own write must leave the seats alone.
  writeJson("seats", {
    maxRounds: 7,
    c1: { provider: "claude", model: "opus", thinking: "high", mode: "acceptEdits" },
    c2: { provider: "codex", model: "luna", thinking: "medium", mode: "auto", fast: true },
  });
  eq(writeSettingsImpl(slotInput("c1", true)).ok, true, "a seat-card save beside a round cap succeeds");
  eq(readJson("seats").maxRounds, 7, "a top-level maxRounds survives a seat-card save");
  eq(readSettingsImpl().maxRounds, 7, "the settings read reports the cap");
  eq(readSettingsImpl().error, null, "  with no error for a valid cap");
  eq(writeMaxRoundsImpl({ maxRounds: 5 }).ok, true, "writing the cap succeeds");
  const afterCap = readJson("seats");
  eq(afterCap.maxRounds, 5, "the cap write lands on the top level");
  eq(afterCap.c1 && afterCap.c1.fast, true, "  and leaves seat c1 untouched");
  eq(afterCap.c2 && afterCap.c2.model, "luna", "  and seat c2 untouched");
  eq(readSettingsImpl().maxRounds, 5, "the settings read round-trips the written cap");
  for (const bad of [2, 11, 3.5, "5"]) {
    const refused = writeMaxRoundsImpl({ maxRounds: bad });
    eq(refused.ok, false, `a cap of ${JSON.stringify(bad)} is refused`);
    has(refused.error, "3 to 10", "  naming the range");
  }
  eq(readJson("seats").maxRounds, 5, "a refused cap write changes nothing");
  writeJson("seats", { maxRounds: "4", c1: { provider: "claude" }, c2: { provider: "codex" } });
  const badCap = readSettingsImpl();
  eq(badCap.maxRounds, 3, "an invalid cap in the file reads as the default");
  has(badCap.error, "maxRounds", "  and the error names the key");
  has(badCap.error, "seats.json", "  and its file");
  writeJson("seats", { c1: { provider: "claude" }, c2: { provider: "codex" } });
  eq(readSettingsImpl().maxRounds, 3, "an absent cap reads as 3");
  eq(readSettingsImpl().error, null, "  without error");
  eq(writeMaxRoundsImpl({ maxRounds: 10 }).ok, true, "the cap can be written into a file that had none");

  // The bounds live twice: shared/rpc.ts (the client builds the Round-cap button row from them) and the
  // server (writeMaxRoundsImpl refuses by them). Only the server copy was exercised, so an rpc copy
  // drifted to 11 would show an 11 button the server then refuses — a dead switch by another route.
  {
    const rpcSource = readFileSync(path.resolve(HERE, "../../../committee-plugin/shared/rpc.ts"), "utf8");
    const serverSource = readFileSync(SERVER, "utf8");
    const bound = (source, name) => {
      const m = new RegExp(`(?:export\\s+)?const ${name} = (\\d+);`).exec(source);
      return m ? Number(m[1]) : null;
    };
    for (const name of ["MIN_ROUNDS", "MAX_ROUNDS", "DEFAULT_MAX_ROUNDS"]) {
      eq(bound(rpcSource, name), bound(serverSource, name), `rpc.ts and the server agree on ${name}`);
    }
    eq(bound(rpcSource, "MAX_ROUNDS"), 10, "  and the shared ceiling is ten rounds");

    // Paseo validates every RPC name at plugin load against /^[a-z][a-z0-9._-]*$/ and a single bad
    // name fails the WHOLE plugin — "committee.settings.writeMaxRounds" took the Committee sidebar
    // down until it was renamed. Typecheck cannot see this; only the daemon did. Pin it here.
    const RPC_NAME = /^[a-z][a-z0-9._-]*$/;
    const names = [...rpcSource.matchAll(/name:\s*"([^"]+)"/g)].map((m) => m[1]);
    check(names.length >= 13, "rpc.ts declares the plugin's RPC names", `${names.length} found`);
    for (const name of names) {
      check(RPC_NAME.test(name), `RPC name is one Paseo will load: ${name}`);
    }
  }
  eq(readJson("seats").maxRounds, 10, "  and lands beside the seats");
  eq(readJson("seats").c1 && readJson("seats").c1.provider, "claude", "  which are still there");

  // The Start tab's Grill-me path creates one attended agent. It must not detach the loop driver
  // before the user answers and confirms the interview.
  const preflightSkills = readJson("loop");
  preflightSkills.workflowSkills.loop.grillMe = false;
  preflightSkills.workflowSkills.committee.grillMe = true;
  preflightSkills.workflowSkills.orchestration.grillMe = true; // legacy setting must not affect the decision
  writeJson("loop", preflightSkills);
  const preflightCalls = [];
  const preflight = await startLoopImpl({
    problem: "A feature needs a decision before it can be implemented safely.",
    repo: home,
    project: "PreflightTest",
    maxJudgements: 2,
  }, { agents: { create: async (request) => {
    preflightCalls.push(request);
    return { id: "preflight-agent-1" };
  } } }, path.join(home, "fake-loop-run.mjs"));
  eq(preflight.ok, true, "Grill-me preflight starts");
  eq(preflight.preflight, true, "Grill-me path does not report a detached chain");
  eq(preflight.agentId, "preflight-agent-1", "Grill-me agent id reaches the UI");
  eq(preflightCalls.length, 1, "only one attended agent is created");
  eq(preflightCalls[0].config.provider, "claude/opus", "preflight uses the configured Arbiter");
  has(preflightCalls[0].prompt, "wait for the user to confirm shared understanding", "preflight waits for the user");
  has(preflightCalls[0].prompt, "grilling SKILL.md directly", "preflight can run when the grill-me alias is user-only");
  has(preflightCalls[0].prompt, "Ask interview questions in your normal chat reply", "preflight questions appear as chat messages");
  has(preflightCalls[0].prompt, "do not call request_user_input_async", "preflight avoids Paseo question-tool permission requests");
  has(preflightCalls[0].prompt, "do not ask the user any further question", "no questions carry into the chain");
  has(preflightCalls[0].prompt, "Read and follow the installed i-have-adhd/SKILL.md", "preflight Arbiter receives i-have-adhd");
  has(preflightCalls[0].prompt, "Do not auto-use the base ponytail skill as Arbiter", "preflight Arbiter does not auto-use Ponytail");
  has(preflightCalls[0].prompt, "Honor an explicit user request for a named ponytail-* skill", "preflight Arbiter recognizes explicit Ponytail requests");
  const failedPreflight = await startLoopImpl({
    problem: "A feature needs a decision before it can be implemented safely.",
    repo: home,
    project: "PreflightFailure",
    maxJudgements: 2,
  }, { agents: { create: async () => { throw new Error("host offline"); } } }, path.join(home, "fake-loop-run.mjs"));
  eq(failedPreflight.ok, false, "failed agent creation does not report a started chain");
  has(failedPreflight.error, "host offline", "failed agent creation reports why");
  has(grillPreflightPrompt({ problemPath: "P", repo: "R", project: "X", maxJudgements: 1, iHaveAdhd: false }),
    "Do not use i-have-adhd", "disabled i-have-adhd does not reach the preflight Arbiter");
  preflightSkills.workflowSkills.committee.grillMe = false;
  preflightSkills.workflowSkills.loop.grillMe = true;
  writeJson("loop", preflightSkills);
  const loopPreflight = await startLoopImpl({
    problem: "Loop Grill-me also belongs to the Arbiter.", repo: home, project: "LoopPreflight", maxJudgements: 2,
  }, { agents: { create: async () => ({ id: "loop-preflight-agent" }) } }, path.join(home, "fake-loop-run.mjs"));
  eq(loopPreflight.preflight, true, "Loop Grill-me alone starts an attended Arbiter preflight");

  preflightSkills.workflowSkills.loop.grillMe = false;
  writeJson("loop", preflightSkills);
  const fakeRunner = path.join(home, "fake-loop-run.mjs");
  writeFileSync(fakeRunner, "");
  const orchestrationOnly = await startLoopImpl({
    problem: "Legacy Orchestration Grill-me must not start an attended agent.",
    repo: home, project: "OrchestrationOnly", maxJudgements: 2,
  }, { agents: { create: async () => { preflightCalls.push("unexpected"); } } }, fakeRunner);
  eq(orchestrationOnly.ok, true, "legacy Orchestration Grill-me permits a normal loop start");
  eq(orchestrationOnly.preflight, false, "legacy Orchestration Grill-me never starts a preflight");
  eq(preflightCalls.length, 1, "legacy Orchestration Grill-me never creates an attended agent");

  const calls = [];
  const fakePaseo = {
    providers: {
      listFeatures(request) {
        calls.push(request);
        if (Object.prototype.hasOwnProperty.call(request, "model")) {
          throw new Error("model must be combined into provider");
        }
        if (request.provider === "claude/opus") {
          return Promise.resolve({ provider: "claude", features: [{ id: "fast_mode" }], error: null });
        }
        if (request.provider === "claude/fable") {
          return Promise.resolve({ provider: "claude", features: [], error: null });
        }
        if (request.provider === "copilot/missing") {
          return Promise.resolve({ provider: "copilot", error: "Provider is unavailable" });
        }
        return Promise.reject(new Error("timeout while probing provider"));
      },
    },
  };
  const capabilityResult = await readProviderCapabilitiesImpl(fakePaseo, {
    pairs: [
      { provider: "claude", model: "opus" },
      { provider: "claude", model: "fable" },
      { provider: "copilot", model: "missing" },
      { provider: "codex", model: "timeout" },
    ],
  });
  eq(capabilityResult.capabilities[0].status, "supported", "fast_mode feature maps to supported");
  eq(capabilityResult.capabilities[1].status, "unsupported", "a successful list without fast_mode maps to unsupported");
  eq(capabilityResult.capabilities[2].status, "unknown", "a provider error maps to unknown");
  eq(capabilityResult.capabilities[3].status, "unknown", "a timeout maps to unknown");
  has(capabilityResult.capabilities[2].reason, "unavailable", "provider error remains human-readable");
  has(capabilityResult.capabilities[3].reason, "timeout", "timeout reason remains human-readable");
  eq(calls.length, 4, "capability RPC probes every requested pair");
  eq(calls[0].provider, "claude/opus", "capability RPC combines provider and model");
  eq(calls[0].cwd, home, "capability RPC passes COMMITTEE_HOME as cwd");
  check(!Object.prototype.hasOwnProperty.call(calls[0], "model"), "capability RPC does not pass a separate model field");

  eq(
    fastCapabilityFromResponse({ provider: "claude", model: "opus" }, { payload: { features: [{ id: "fast_mode" }] } }).status,
    "supported",
    "capability mapper accepts a payload wrapper",
  );

  // The helper is deliberately kept in the client file, but it has no React dependencies. Extract
  // just that pure section so this Node suite tests the actual implementation and not a duplicate.
  const clientSource = readFileSync(CLIENT, "utf8");
  const helperStart = clientSource.indexOf("const FAST_UNSUPPORTED_WARNING");
  const functionStart = clientSource.indexOf("export function fastControlState", helperStart);
  const bodyStart = clientSource.indexOf("{", functionStart);
  let depth = 0;
  let functionEnd = -1;
  for (let i = bodyStart; i < clientSource.length; i++) {
    if (clientSource[i] === "{") depth++;
    if (clientSource[i] === "}") {
      depth--;
      if (depth === 0) {
        functionEnd = i + 1;
        break;
      }
    }
  }
  check(helperStart >= 0 && functionStart >= 0 && functionEnd > functionStart, "client exposes the pure Fast state helper");
  const helperSource = clientSource.slice(helperStart, functionEnd);
  const helperModule = await import(`data:text/javascript,${encodeURIComponent(stripTypeScriptTypes(helperSource))}`);
  const stateCases = [
    [false, "supported", { disabled: false, danger: false, repair: false, message: null, saveDisabled: false }],
    [true, "supported", { disabled: false, danger: false, repair: false, message: null, saveDisabled: false }],
    [false, "unsupported", { disabled: true, danger: false, repair: false, message: "This model does not offer Fast.", saveDisabled: false }],
    [true, "unsupported", { disabled: true, danger: true, repair: true, message: "Fast is on in this file, but the selected model does not offer it. The runner will refuse to launch this slot. Press Turn Fast off and Save, or choose a model that offers Fast.", saveDisabled: true }],
    [false, "unknown", { disabled: true, danger: false, repair: false, message: "Fast availability could not be checked, so it stays off.", saveDisabled: false }],
    [true, "unknown", { disabled: true, danger: false, repair: true, message: "Fast is on in this file. Availability could not be checked, so it was left as saved.", saveDisabled: false }],
  ];
  for (const [fast, status, expected] of stateCases) {
    eq(
      JSON.stringify(helperModule.fastControlState(fast, { provider: "p", model: "m", status, reason: "fixture" })),
      JSON.stringify(expected),
      `Fast state ${status}/${fast}`,
    );
  }
} finally {
  if (previousHome === undefined) delete process.env.COMMITTEE_HOME;
  else process.env.COMMITTEE_HOME = previousHome;
  if (previousPaseoHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousPaseoHome;
  if (!path.resolve(home).startsWith(path.resolve(os.tmpdir()) + path.sep)) {
    throw new Error(`refusing to remove unexpected test directory: ${home}`);
  }
  rmSync(home, { recursive: true, force: true });
}

check(existsSync(SERVER), "server source remained available during the suite");
console.log(failures === 0 ? "\nplugin settings tests passed" : `\n${failures} plugin settings test(s) failed`);
process.exit(failures === 0 ? 0 : 1);
