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
const SERVER = path.resolve(HERE, "../../../committee-plugin/committee.server.ts");
const CLIENT = path.resolve(HERE, "../../../committee-plugin/main.client.tsx");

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
const home = mkdtempSync(path.join(os.tmpdir(), "committee-plugin-settings-"));
process.env.COMMITTEE_HOME = home;

const { fastCapabilityFromResponse, readProviderCapabilitiesImpl, readSettingsImpl, startLoopImpl, writeSettingsImpl } =
  await import(pathToFileURL(SERVER).href);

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

  const malformed = readSettingsImpl();
  const c1 = malformed.slots.find((slot) => slot.key === "c1");
  const independent = malformed.slots.find((slot) => slot.key === "reviewer.independent");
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

  // Two cards in this panel configure agents that only the chain driver ever launches: `loop.json`
  // is read by loop-run.mjs and by nothing else, and invoking /committee or /orchestration by hand
  // makes the invoking session the Arbiter or the Orchestrator. A user changed the Orchestrator's
  // model here, saw "Applied", and nothing happened. The card has to say so where it is edited.
  {
    const settings = readSettingsImpl();
    const scoped = settings.slots.filter((slot) => slot.scope).map((slot) => slot.key).sort();
    eq(JSON.stringify(scoped), JSON.stringify(["arbiter", "orchestrator"]), "exactly the two loop slots are marked chain-only");
    for (const slot of settings.slots) {
      const fromLoop = slot.file === "loop";
      check(
        Boolean(slot.scope) === fromLoop,
        `${slot.key}: the scope note follows the file that only the driver reads`,
        `file=${slot.file} scope=${JSON.stringify(slot.scope)}`,
      );
      check(typeof slot.scope === "string", `${slot.key}: every slot carries a scope string`);
    }
    has(settings.slots.find((s) => s.key === "arbiter").scope, "/committee", "the Arbiter's note names the command that ignores it");
    has(settings.slots.find((s) => s.key === "orchestrator").scope, "/orchestration", "the Orchestrator's note names the command that ignores it");

    // The field must survive the wire. SlotSchema is a z.object, which strips unknown keys, so a
    // server-only change would make the badge silently never render — the same class of bug as the
    // dead card it exists to explain.
    const rpcSource = readFileSync(path.resolve(HERE, "../../../committee-plugin/rpc.ts"), "utf8");
    const slotSchema = rpcSource.slice(rpcSource.indexOf("const SlotSchema"), rpcSource.indexOf("});", rpcSource.indexOf("const SlotSchema")));
    check(/\bscope:\s*z\.string\(\)/.test(slotSchema), "SlotSchema declares scope, so the server's value is not stripped in transit");
    // Required, the field turns a version skew into a dead panel: a client newer than the daemon's
    // installed server receives slots with no `scope`, SlotSchema refuses the whole payload, and the
    // settings surface renders nothing at all rather than losing one badge.
    check(
      /\bscope:\s*z\.string\(\)\.default\(""\)/.test(slotSchema),
      "and defaults it, so a server that does not send it costs a badge rather than the panel",
      slotSchema.slice(slotSchema.indexOf("scope:"), slotSchema.indexOf("scope:") + 60),
    );

    // Both renderings of the scope were deletable in silence. `noUnusedLocals` is off, so a
    // ScopePill nobody calls and a SCOPE_BADGE nobody reads raise nothing from typecheck, and no
    // suite read the surface: a verifier removed the element and the sentence together and run-all
    // and typecheck both stayed green. The badge and that sentence *are* the fix for the reported
    // bug — a user editing a card that silently does nothing — so they are asserted against the
    // shipped source, the same way the Fast helper below is.
    const surface = readFileSync(CLIENT, "utf8");
    check(/\{slot\.scope\s*\?\s*<ScopePill/.test(surface), "the scope badge is rendered for a scoped slot, not merely defined");
    check(
      /\{slot\.scope\s*\?\s*<Text[^>]*>\{slot\.scope\}<\/Text>/.test(surface),
      "and the sentence that says what the badge costs is rendered beside it",
    );
    check(
      /function ScopePill[\s\S]{0,600}\{SCOPE_BADGE\}/.test(surface),
      "the badge renders the SCOPE_BADGE text rather than a second copy of it",
    );

    // A new SLOTS field must stay out of the config file: writeSettingsImpl walks a fixed list of
    // names, and this is the check that says so rather than assuming it.
    writeSettingsImpl(slotInput("orchestrator", false));
    const written = readJson("loop").orchestrator;
    check(!Object.prototype.hasOwnProperty.call(written, "scope"), "scope is never written into loop.json", JSON.stringify(written));
  }

  // The Start tab is the only surface a person who is not in a terminal can start a chain from, and
  // it could only ever start the slow one: the vector hardcoded `--problem`, so the panel that now
  // says "Chains only" pointed at chains you could not start from a plan. The plan route existed
  // exactly to skip a committee there is nothing for, and it was reachable from a command line only.
  //
  // The spawn is injected rather than left to fire: this asserts the exact argument vector, and a
  // real detached child would also be a real chain.
  {
    const runner = path.join(home, "loop-run.mjs");
    writeFileSync(runner, "// never executed: the spawn is injected below\n");
    const repo = path.join(home, "repo");
    mkdirSync(repo, { recursive: true });
    const previousRunner = process.env.COMMITTEE_LOOP_RUNNER;
    process.env.COMMITTEE_LOOP_RUNNER = runner;
    const spawned = [];
    const spawn = (exe, args) => {
      spawned.push({ exe, args });
      return { pid: 4242, unref() {} };
    };
    try {
      const problemText = "The scheduler is one function and nobody can test it.";
      const asProblem = startLoopImpl({ problem: problemText, repo, project: "PanelTest", maxJudgements: 2 }, { spawn });
      eq(asProblem.ok, true, "the panel can still start a problem chain");
      check(spawned[0].args.includes("--problem"), "a problem chain is started with --problem", JSON.stringify(spawned[0].args));
      check(!spawned[0].args.includes("--from-plan"), "and never with --from-plan");
      eq(
        spawned[0].args[spawned[0].args.indexOf("--problem") + 1],
        asProblem.problemPath,
        "the flag names the file the panel just wrote",
      );
      check(readFileSync(asProblem.problemPath, "utf8").startsWith(problemText), "which holds the text that was typed");
      check(asProblem.problemPath.includes(`${path.sep}problems${path.sep}`), "a problem is stored under problems/", asProblem.problemPath);

      const planText = "Move the retry budget into the scheduler and delete the per-worker copy.";
      const asPlan = startLoopImpl({ problem: planText, repo, project: "PanelTest", maxJudgements: 2, kind: "plan" }, { spawn });
      eq(asPlan.ok, true, "and it can start a plan chain");
      check(spawned[1].args.includes("--from-plan"), "a plan chain is started with --from-plan", JSON.stringify(spawned[1].args));
      check(!spawned[1].args.includes("--problem"), "and never with --problem, which the driver refuses alongside it");
      eq(
        spawned[1].args[spawned[1].args.indexOf("--from-plan") + 1],
        asPlan.problemPath,
        "the plan flag names the file the panel just wrote",
      );
      check(readFileSync(asPlan.problemPath, "utf8").startsWith(planText), "which holds the plan that was typed");
      check(asPlan.problemPath.includes(`${path.sep}plans${path.sep}`), "a plan is stored under plans/, beside the problems", asPlan.problemPath);
      check(asPlan.logPath.endsWith(".log") && asPlan.logPath !== asProblem.logPath, "and each start gets its own log");
      eq(spawned[1].args[spawned[1].args.indexOf("--max-judgements") + 1], "2", "the cap still travels with a plan chain");
      check(!spawned[1].args.includes("--from-judgement"), "neither entrance ever passes an adoption flag");
    } finally {
      if (previousRunner === undefined) delete process.env.COMMITTEE_LOOP_RUNNER;
      else process.env.COMMITTEE_LOOP_RUNNER = previousRunner;
    }

    // The panel has to offer the choice, not just be able to carry it: the client is the surface the
    // reported bug was reported against.
    const startTab = readFileSync(CLIENT, "utf8");
    check(/kind:\s*"plan"|kind\s*===\s*"plan"/.test(startTab), "the Start tab knows the two entrances apart");
    check(/start\(\{[^}]*kind[^}]*\}\)/.test(startTab), "and sends the chosen one to the server", startTab.slice(startTab.indexOf("start({"), startTab.indexOf("start({") + 120));
  }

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
  rmSync(home, { recursive: true, force: true });
}

check(existsSync(SERVER), "server source remained available during the suite");
console.log(failures === 0 ? "\nplugin settings tests passed" : `\n${failures} plugin settings test(s) failed`);
process.exit(failures === 0 ? 0 : 1);
