// Backend implementations. Node lives only in this file.
//
// Everything here reads the same files the runners already own — `~/.committee/*.json`, the
// judgement and run directories — rather than keeping a second copy of that state. The filesystem
// is the source of truth for the whole system; a plugin that cached it would be the fourth thing
// that could disagree with it.

import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { ConfigName } from "../shared/rpc";

const MAX_ARTIFACT_BYTES = 200_000;

export const committeeHome = () => process.env.COMMITTEE_HOME || path.join(homedir(), ".committee");

// COMMITTEE_DOCS matches the loop driver, which reads the same variable to decide where judgements
// and runs live. Keeping the two in step is what lets this be exercised against a throwaway tree
// instead of the user's own judgement history — a delete path should never be tested on real work.
const documentsRoot = () => {
  if (process.env.COMMITTEE_DOCS) return process.env.COMMITTEE_DOCS;
  const docs = path.join(homedir(), "Documents");
  return existsSync(docs) ? docs : path.join(homedir(), ".local", "share");
};

/**
 * Display names from Paseo's own config (`agents.providers.<id>.label`).
 *
 * The daemon's provider snapshot reports the raw id for a custom provider ("codex-sub"), so a
 * picker built from it alone cannot tell two Codex profiles apart. The label the user wrote in
 * config.json is the name they expect to see.
 */
function paseoProviderConfig(): Record<string, any> {
  const home = process.env.PASEO_HOME || path.join(homedir(), ".paseo");
  try {
    const cfg = JSON.parse(readFileSync(path.join(home, "config.json"), "utf8"));
    const providers = cfg?.agents?.providers;
    return providers && typeof providers === "object" ? providers : {};
  } catch {
    return {};
  }
}

function paseoProviderLabels(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [id, v] of Object.entries(paseoProviderConfig())) {
    if (v && typeof v.label === "string" && v.label.trim()) out[id] = v.label.trim();
  }
  return out;
}

/** Profiles the user defined on top of a first-class provider (`extends`), e.g. a second Codex home. */
function paseoCustomProviders(): Array<{ id: string; extends: string }> {
  const out: Array<{ id: string; extends: string }> = [];
  for (const [id, v] of Object.entries(paseoProviderConfig())) {
    if (v && typeof v.extends === "string" && v.enabled !== false)
      out.push({ id, extends: v.extends });
  }
  return out;
}

const LOOP_NONINTERACTIVE_MODES: Record<string, string> = {
  claude: "bypassPermissions",
  codex: "full-access",
};

/** The root of a provider's `extends` chain, the way the machinery's providerFamily resolves it. */
function providerFamilyOf(id: string): string {
  const config = paseoProviderConfig();
  const seen = new Set<string>();
  let current = id;
  while (!seen.has(current) && typeof config[current]?.extends === "string") {
    seen.add(current);
    current = config[current].extends;
  }
  return current;
}

const judgementRoot = () => path.join(documentsRoot(), "Committee");
const runRoot = () => path.join(documentsRoot(), "Orchestration");

/**
 * Artifact reads are confined to the three roots this plugin is about.
 *
 * Not because a caller is hostile — the surface is the only caller — but because a path bug should
 * fail loudly here rather than quietly hand back an unrelated file from the daemon machine.
 */
function assertReadable(target: string): string {
  const resolved = path.resolve(target);
  const roots = [judgementRoot(), runRoot(), committeeHome()].map((r) => path.resolve(r));
  const inside = roots.some((root) => resolved === root || resolved.startsWith(root + path.sep));
  if (!inside) {
    throw new Error(`path is outside the committee, orchestration, and config roots: ${resolved}`);
  }
  return resolved;
}

const iso = (ms: number) => (ms > 0 ? new Date(ms).toISOString() : "");

function newestMtime(dir: string, depth = 3): number {
  let newest = 0;
  const walk = (d: string, left: number) => {
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (left > 0) walk(p, left - 1);
        continue;
      }
      try {
        const m = statSync(p).mtimeMs;
        if (m > newest) newest = m;
      } catch {
        /* vanished between readdir and stat */
      }
    }
  };
  walk(dir, depth);
  return newest;
}

const listDirs = (dir: string): string[] => {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
};

// ---------------------------------------------------------------- config

const configPath = (name: ConfigName) => path.join(committeeHome(), `${name}.json`);

/** One line naming who sits where, so the surface can show the shape without parsing it again. */
function summariseConfig(name: ConfigName, text: string): string {
  let parsed: Record<string, any>;
  try {
    parsed = JSON.parse(text);
  } catch {
    return "invalid JSON";
  }
  const describe = (v: any) =>
    v && typeof v === "object" && typeof v.provider === "string"
      ? `${v.provider}/${v.model || "default"}${v.thinking ? ` · ${v.thinking}` : ""}`
      : null;
  const parts = Object.entries(parsed)
    .filter(([k]) => !k.startsWith("$"))
    .map(([k, v]) => {
      const d = describe(v);
      return d ? `${k}: ${d}` : null;
    })
    .filter(Boolean);
  return parts.length ? parts.join("   ") : "no roles configured";
}

export function readConfigsImpl() {
  const home = committeeHome();
  const names: ConfigName[] = ["seats", "roles", "loop"];
  return {
    home,
    files: names.map((name) => {
      const p = configPath(name);
      const exists = existsSync(p);
      const text = exists ? readFileSync(p, "utf8") : "";
      return {
        name,
        path: p,
        exists,
        text,
        summary: exists ? summariseConfig(name, text) : "not created yet",
      };
    }),
  };
}

export function writeConfigImpl(name: ConfigName, text: string) {
  try {
    JSON.parse(text);
  } catch (e: any) {
    return { ok: false, error: `not valid JSON: ${e.message}`, summary: "" };
  }
  const p = configPath(name);
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, text.endsWith("\n") ? text : `${text}\n`);
  return { ok: true, error: null, summary: summariseConfig(name, text) };
}

// ---------------------------------------------------------------- settings

/**
 * Every configurable agent, named by what it does.
 *
 * The three files are not three views of one thing — each answers to a different launcher, and the
 * split is load-bearing. `seats.json` is read only by the committee spawn script; the Arbiter must
 * never read it, because it names which model sits in C1 and C2 and that is the whole blinding
 * mechanism. So the Arbiter's own model lives in `loop.json` beside the Orchestrator's, and this
 * listing groups it under Committee by role while keeping it visibly apart from the seats.
 */
const SLOTS = [
  {
    key: "c1",
    group: "committee",
    file: "seats",
    objectKey: "c1",
    prefix: "",
    label: "Seat C1",
    note: "A committee member. Analysis only — never edits the repository.",
  },
  {
    key: "c2",
    group: "committee",
    file: "seats",
    objectKey: "c2",
    prefix: "",
    label: "Seat C2",
    note: "The second member. A different provider decorrelates the two readings.",
  },
  {
    key: "arbiter",
    group: "committee",
    file: "loop",
    objectKey: "arbiter",
    prefix: "",
    label: "Arbiter",
    note: "Not a seat. Frames the problem, reads the evidence, writes the verdict — and never reads the seat file.",
  },
  {
    key: "finder",
    group: "orchestration",
    file: "roles",
    objectKey: "finder",
    prefix: "",
    label: "Finder",
    note: "Locates code and describes structure. Read-only.",
  },
  {
    key: "implementer",
    group: "orchestration",
    file: "roles",
    objectKey: "implementer",
    prefix: "",
    label: "Implementer",
    note: "Writes the change in its own worktree and commits it there.",
  },
  {
    key: "reviewer",
    group: "orchestration",
    file: "roles",
    objectKey: "reviewer",
    prefix: "",
    label: "Reviewer",
    note: "Reads the diff against the brief.",
  },
  {
    key: "reviewer.independent",
    group: "orchestration",
    file: "roles",
    objectKey: "reviewer",
    prefix: "independent",
    label: "Cross-review",
    note: "A fresh Reviewer session checks the same change and is told not to read the first review. The same provider and model are allowed.",
  },
  {
    key: "orchestrator",
    group: "orchestration",
    file: "loop",
    objectKey: "orchestrator",
    prefix: "",
    label: "Orchestrator",
    note: "Drives the run, cross-verifies the review, and merges. Never edits a file.",
  },
] as const;

const field = (prefix: string, name: string) =>
  prefix ? prefix + name[0].toUpperCase() + name.slice(1) : name;

// The committee's round cap, a top-level key in seats.json beside the seats. The range mirrors the
// machinery's shared `assertMaxRounds`; this file cannot import that library (Paseo loads the
// plugin from its own directory), so the numbers are repeated here and pinned by the plugin suite.
const MIN_ROUNDS = 3;
const MAX_ROUNDS = 10;
const DEFAULT_MAX_ROUNDS = 3;
const MIN_HANDOFFS = 1;
const MAX_HANDOFFS = 10;
const DEFAULT_HANDOFFS = 5;

const validHandoffs = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= MIN_HANDOFFS && (value as number) <= MAX_HANDOFFS;
const WORKFLOWS = ["committee", "orchestration", "loop"] as const;
type Workflow = (typeof WORKFLOWS)[number];
type WorkflowSkills = { grillMe: boolean; ponytail: boolean; iHaveAdhd: boolean };
const DEFAULT_WORKFLOW_SKILLS = (): Record<Workflow, WorkflowSkills> => ({
  committee: { grillMe: false, ponytail: false, iHaveAdhd: false },
  orchestration: { grillMe: false, ponytail: false, iHaveAdhd: false },
  loop: { grillMe: false, ponytail: false, iHaveAdhd: false },
});

function workflowSkillsFrom(doc: Record<string, any>, errors: string[]) {
  const skills = DEFAULT_WORKFLOW_SKILLS();
  const raw = doc.workflowSkills;
  if (raw === undefined) return skills;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    errors.push("loop.json key workflowSkills must be an object");
    return skills;
  }
  for (const workflow of WORKFLOWS) {
    const item = raw[workflow];
    if (item === undefined) continue;
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      errors.push(`loop.json workflowSkills.${workflow} must be an object`);
      continue;
    }
    for (const key of ["grillMe", "ponytail", "iHaveAdhd"] as const) {
      if (
        (workflow === "committee" && key === "ponytail") ||
        (workflow === "orchestration" && key === "grillMe")
      )
        continue;
      if (item[key] === undefined) continue;
      if (typeof item[key] !== "boolean")
        errors.push(`loop.json workflowSkills.${workflow}.${key} must be a boolean`);
      else skills[workflow][key] = item[key];
    }
  }
  return skills;
}

function maxRoundsError(value: unknown): string | null {
  if (value === undefined) return null;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < MIN_ROUNDS ||
    value > MAX_ROUNDS
  ) {
    return `seats.json key maxRounds must be an integer from ${MIN_ROUNDS} to ${MAX_ROUNDS}; got ${JSON.stringify(value)}`;
  }
  return null;
}

function readJson(name: ConfigName): Record<string, any> {
  const p = configPath(name);
  if (!existsSync(p)) return {};
  try {
    const doc = JSON.parse(readFileSync(p, "utf8"));
    return doc && typeof doc === "object" && !Array.isArray(doc) ? doc : {};
  } catch {
    return {};
  }
}

export function readSettingsImpl() {
  const cache: Partial<Record<ConfigName, Record<string, any>>> = {};
  const load = (n: ConfigName) => (cache[n] ??= readJson(n));
  const errors: string[] = [];
  for (const n of ["seats", "roles", "loop"] as ConfigName[]) {
    const p = configPath(n);
    if (!existsSync(p)) continue;
    try {
      const doc = JSON.parse(readFileSync(p, "utf8"));
      if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
        errors.push(`${n}.json must contain a JSON object`);
      }
    } catch (e: any) {
      // Named rather than swallowed: a file that will not parse makes every slot read as empty,
      // which looks like "nothing is configured" instead of "this file is broken".
      errors.push(`${n}.json is not valid JSON: ${e.message}`);
    }
  }
  const slots = SLOTS.map((s) => {
    const obj = load(s.file as ConfigName)[s.objectKey] ?? {};
    const get = (k: string) => {
      const v = obj[field(s.prefix, k)];
      return typeof v === "string" ? v : "";
    };
    const fastKey = field(s.prefix, "fast");
    const fastValue = obj[fastKey];
    if (Object.prototype.hasOwnProperty.call(obj, fastKey) && typeof fastValue !== "boolean") {
      errors.push(`${s.file}.json slot ${s.key} key ${fastKey} must be a boolean`);
    }
    return {
      key: s.key,
      group: s.group,
      label: s.label,
      note: s.note,
      file: s.file as ConfigName,
      provider: get("provider"),
      model: get("model"),
      thinking: get("thinking"),
      mode: get("mode"),
      fast: fastValue === true,
    };
  });
  // Named, like a non-boolean fast: an invalid cap reads as the default here but refuses the next
  // spawn by name, and the card should say so before that happens.
  const seatsDoc = load("seats");
  const capError = maxRoundsError(seatsDoc.maxRounds);
  if (capError) errors.push(capError);
  const maxRounds =
    capError || seatsDoc.maxRounds === undefined
      ? DEFAULT_MAX_ROUNDS
      : (seatsDoc.maxRounds as number);
  const workflowSkills = workflowSkillsFrom(load("loop"), errors);
  const reviewer = load("roles").reviewer;
  const independentEnabled = reviewer?.independentEnabled;
  if (independentEnabled !== undefined && typeof independentEnabled !== "boolean")
    errors.push("roles.json key reviewer.independentEnabled must be a boolean");
  // Like the round cap: an invalid value reads as the default here, and review-task.mjs does the same.
  const handoffs = reviewer?.handoffs;
  if (handoffs !== undefined && !validHandoffs(handoffs))
    errors.push(
      `roles.json key reviewer.handoffs must be an integer ${MIN_HANDOFFS}-${MAX_HANDOFFS}`,
    );
  return {
    home: committeeHome(),
    slots,
    maxRounds,
    crossReview: independentEnabled !== false,
    handoffs: validHandoffs(handoffs) ? handoffs : DEFAULT_HANDOFFS,
    workflowSkills,
    error: errors.length ? errors.join(" | ") : null,
  };
}

/** Workflow-wide preferences live beside the lead roles, never beside the blinded seats. */
export function writeWorkflowSkillsImpl(input: {
  workflow: Workflow;
  grillMe: boolean;
  ponytail: boolean;
  iHaveAdhd: boolean;
}) {
  if (
    !WORKFLOWS.includes(input.workflow) ||
    typeof input.grillMe !== "boolean" ||
    typeof input.ponytail !== "boolean" ||
    typeof input.iHaveAdhd !== "boolean"
  ) {
    return { ok: false, error: "invalid workflow skill preference" };
  }
  const p = configPath("loop");
  let doc: Record<string, any> = {};
  if (existsSync(p)) {
    try {
      doc = JSON.parse(readFileSync(p, "utf8"));
    } catch (e: any) {
      return {
        ok: false,
        error: `refusing to overwrite loop.json, which is not valid JSON: ${e.message}`,
      };
    }
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return { ok: false, error: "refusing to overwrite loop.json, which must contain an object" };
  }
  if (
    doc.workflowSkills !== undefined &&
    (!doc.workflowSkills ||
      typeof doc.workflowSkills !== "object" ||
      Array.isArray(doc.workflowSkills))
  ) {
    return { ok: false, error: "loop.json key workflowSkills must be an object" };
  }
  doc.workflowSkills ||= {};
  doc.workflowSkills[input.workflow] = {
    grillMe: input.workflow === "orchestration" ? false : input.grillMe,
    ponytail: input.workflow === "committee" ? false : input.ponytail,
    iHaveAdhd: input.iHaveAdhd,
  };
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(doc, null, 2) + "\n");
  return { ok: true, error: null };
}

/**
 * Writes the round cap back, leaving every seat untouched.
 *
 * The same read-modify-write as a slot save: the cap and the seats share one document, and the
 * seat-card save above preserves the cap for the same reason this preserves the seats.
 */
export function writeMaxRoundsImpl(input: { maxRounds: number }) {
  const error = maxRoundsError(input.maxRounds);
  if (error) return { ok: false, error };
  const p = configPath("seats");
  let doc: Record<string, any> = {};
  if (existsSync(p)) {
    try {
      doc = JSON.parse(readFileSync(p, "utf8"));
    } catch (e: any) {
      return {
        ok: false,
        error: `refusing to overwrite seats.json, which is not valid JSON: ${e.message}`,
      };
    }
  }
  doc.maxRounds = input.maxRounds;
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(doc, null, 2) + "\n");
  return { ok: true, error: null };
}

/** Turns the Orchestration cross-review on or off; review-task.mjs reads it per attempt. */
export function writeCrossReviewImpl(input: { enabled: boolean }) {
  if (typeof input.enabled !== "boolean") return { ok: false, error: "enabled must be a boolean" };
  const p = configPath("roles");
  let doc: Record<string, any> = {};
  if (existsSync(p)) {
    try {
      doc = JSON.parse(readFileSync(p, "utf8"));
    } catch (e: any) {
      return {
        ok: false,
        error: `refusing to overwrite roles.json, which is not valid JSON: ${e.message}`,
      };
    }
  }
  const reviewer = (doc.reviewer ??= {});
  // On is the default, so the key is written only to say off.
  if (input.enabled) delete reviewer.independentEnabled;
  else reviewer.independentEnabled = false;
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(doc, null, 2) + "\n");
  return { ok: true, error: null };
}

/** Caps the handoffs between the two Orchestration reviewers; review-task.mjs freezes it per attempt. */
export function writeHandoffsImpl(input: { handoffs: number }) {
  if (!validHandoffs(input.handoffs))
    return { ok: false, error: `handoffs must be an integer ${MIN_HANDOFFS}-${MAX_HANDOFFS}` };
  const p = configPath("roles");
  let doc: Record<string, any> = {};
  if (existsSync(p)) {
    try {
      doc = JSON.parse(readFileSync(p, "utf8"));
    } catch (e: any) {
      return {
        ok: false,
        error: `refusing to overwrite roles.json, which is not valid JSON: ${e.message}`,
      };
    }
  }
  (doc.reviewer ??= {}).handoffs = input.handoffs;
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(doc, null, 2) + "\n");
  return { ok: true, error: null };
}

/**
 * Writes one slot back, leaving every other key in the file untouched.
 *
 * Read-modify-write of the parsed object rather than a text edit: the file is small, and a partial
 * text patch is how a config ends up half-updated. An empty value removes the key instead of
 * writing `""`, because the runners treat a missing field as "use the provider default" and an
 * empty string as a value to pass on the command line.
 */
export function writeSettingsImpl(input: {
  key: string;
  provider: string;
  model: string;
  thinking: string;
  mode: string;
  fast: boolean;
}) {
  const slot = SLOTS.find((s) => s.key === input.key);
  if (!slot) return { ok: false, error: `unknown slot: ${input.key}` };
  // Mirrors loop-run.mjs: a chain stage has no one to answer a permission prompt.
  if (slot.file === "loop" && input.provider) {
    const expected = LOOP_NONINTERACTIVE_MODES[providerFamilyOf(input.provider)];
    if (!expected || input.mode !== expected) {
      return {
        ok: false,
        error: `${slot.label} needs a noninteractive mode: ${expected ?? "this provider has none the loop accepts"}`,
      };
    }
  }

  const p = configPath(slot.file as ConfigName);
  let doc: Record<string, any> = {};
  if (existsSync(p)) {
    try {
      doc = JSON.parse(readFileSync(p, "utf8"));
    } catch (e: any) {
      return {
        ok: false,
        error: `refusing to overwrite ${slot.file}.json, which is not valid JSON: ${e.message}`,
      };
    }
  }
  const obj = (doc[slot.objectKey] ??= {});
  for (const [name, value] of [
    ["provider", input.provider],
    ["model", input.model],
    ["thinking", input.thinking],
    ["mode", input.mode],
  ] as const) {
    const k = field(slot.prefix, name);
    if (value) obj[k] = value;
    else delete obj[k];
  }
  const fastKey = field(slot.prefix, "fast");
  if (input.fast === true) obj[fastKey] = true;
  else delete obj[fastKey];
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(doc, null, 2) + "\n");
  return { ok: true, error: null };
}

const FAST_FEATURE_ID = "fast_mode";

type ProviderModelPair = { provider: string; model: string };
type FastCapability = ProviderModelPair & {
  status: "supported" | "unsupported" | "unknown";
  reason: string;
};

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object") {
    const value = error as { message?: unknown; error?: unknown };
    if (typeof value.message === "string") return value.message;
    if (typeof value.error === "string") return value.error;
  }
  return String(error);
}

/** Maps a successful feature list or a caught provider failure to the UI's three-state contract. */
export function fastCapabilityFromResponse(
  pair: ProviderModelPair,
  response: unknown,
): FastCapability {
  const payload =
    response &&
    typeof response === "object" &&
    "payload" in response &&
    response.payload &&
    typeof response.payload === "object"
      ? response.payload
      : response;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return {
      ...pair,
      status: "unknown",
      reason: "Fast availability could not be checked: the provider returned no feature list.",
    };
  }

  const value = payload as { error?: unknown; features?: unknown };
  if (value.error !== undefined && value.error !== null && String(value.error).trim()) {
    return {
      ...pair,
      status: "unknown",
      reason: `Fast availability could not be checked: ${errorText(value.error)}`,
    };
  }
  if (!Array.isArray(value.features)) {
    return {
      ...pair,
      status: "unknown",
      reason: "Fast availability could not be checked: the provider returned no feature list.",
    };
  }
  if (value.features.some((feature: any) => feature?.id === FAST_FEATURE_ID)) {
    return { ...pair, status: "supported", reason: "This model offers Fast." };
  }
  return { ...pair, status: "unsupported", reason: "This model does not offer Fast." };
}

/** Probes each requested provider/model through the daemon's already-open Paseo handle. */
export async function readProviderCapabilitiesImpl(
  paseo: any,
  input: { pairs: ProviderModelPair[] },
): Promise<{ capabilities: FastCapability[] }> {
  const capabilities = await Promise.all(
    input.pairs.map(async (pair) => {
      const response = await Promise.resolve()
        .then(() =>
          paseo.providers.listFeatures({
            provider: `${pair.provider}/${pair.model}`,
            cwd: committeeHome(),
          }),
        )
        .catch((error: unknown) => ({ error: errorText(error) }));
      return fastCapabilityFromResponse(pair, response);
    }),
  );
  return { capabilities };
}

function selectableModels(models: any[]) {
  return models
    .filter((m: any) => m.isSelectable !== false)
    .map((m: any) => ({
      id: String(m.id),
      label: String(m.label ?? m.id),
      description: m.description ? String(m.description) : undefined,
      defaultThinkingId: m.defaultThinkingOptionId ? String(m.defaultThinkingOptionId) : null,
      isDefault: m.isDefault === true,
      thinking: (Array.isArray(m.thinkingOptions) ? m.thinkingOptions : []).map((t: any) => ({
        id: String(t.id),
        label: String(t.label ?? t.id),
      })),
    }));
}

/**
 * Asks Paseo what each provider actually offers.
 *
 * Nothing here is hardcoded. Model ids, reasoning levels and mode ids all change with the provider
 * and with Paseo itself, and a stale built-in list would send a run to a model that no longer
 * exists — a failure that surfaces at spawn time, far from the setting that caused it.
 */
export async function readProviderOptionsImpl(paseo: any) {
  // `waitForReady` rather than `snapshot`: provider discovery is lazy, and asking too early reports
  // a provider as `error` when nothing is wrong with it. Codex answered exactly that way once here —
  // its models call failed while a codex process held the state database — and a picker built from
  // that answer would have offered no models at all for a provider that works.
  const snapshot = await paseo.providers
    .waitForReady({ timeoutMs: 20_000 })
    .catch(() => paseo.providers.snapshot().catch(() => null));

  const entries: any[] = Array.isArray(snapshot?.entries) ? snapshot.entries : [];
  const labels = paseoProviderLabels();
  const configuredProviders = paseoProviderConfig();

  const providers = await Promise.all(
    entries
      .filter((e) => e?.provider && e.enabled !== false)
      .map(async (e) => {
        // One snapshot entry usually carries models and modes already. When discovery has not filled
        // them in yet, ask for that provider directly rather than showing an empty picker.
        let models = Array.isArray(e.models) ? e.models : [];
        let modes = Array.isArray(e.modes) ? e.modes : [];
        let error: string | null = e.error ? String(e.error) : null;
        if (!models.length || !modes.length) {
          const [mo, md] = await Promise.all([
            models.length
              ? null
              : paseo.providers
                  .listModels(e.provider)
                  .catch((x: any) => ({ error: String(x?.message ?? x) })),
            modes.length
              ? null
              : paseo.providers
                  .listModes(e.provider)
                  .catch((x: any) => ({ error: String(x?.message ?? x) })),
          ]);
          if (Array.isArray(mo?.models)) models = mo.models;
          if (Array.isArray(md?.modes)) modes = md.modes;
          error = error || mo?.error || md?.error || null;
        }
        const family = configuredProviders[String(e.provider)]?.extends ?? e.provider;
        const preferredMode =
          family === "codex" ? "full-access" : family === "claude" ? "bypassPermissions" : null;
        return {
          id: String(e.provider),
          label: labels[String(e.provider)] ?? String(e.label ?? e.provider),
          status: String(e.status ?? "unknown"),
          error,
          defaultModeId: modes.some((m: any) => m.id === preferredMode)
            ? preferredMode
            : e.defaultModeId
              ? String(e.defaultModeId)
              : (modes.find((m: any) => m.isDefault)?.id ?? null),
          modes: modes.map((m: any) => ({
            id: String(m.id),
            label: String(m.label ?? m.id),
            description: m.description ? String(m.description) : undefined,
          })),
          models: selectableModels(models),
        };
      }),
  );

  // A custom profile may be absent from the snapshot. Its model list can be narrower than its base
  // provider's (for example, an API key allowed to run only one model), so ask for the profile's
  // own catalog instead of copying the base catalog into the picker.
  for (const custom of paseoCustomProviders()) {
    if (providers.some((p) => p.id === custom.id)) continue;
    const base = providers.find((p) => p.id === custom.extends);
    if (!base) continue;
    const result = await paseo.providers
      .listModels(custom.id)
      .catch((e: any) => ({ error: String(e?.message ?? e) }));
    const models = Array.isArray(result?.models) ? selectableModels(result.models) : [];
    const error = result?.error
      ? String(result.error)
      : models.length
        ? null
        : "No models available for this provider.";
    providers.push({
      ...base,
      id: custom.id,
      label: labels[custom.id] ?? custom.id,
      models,
      status: error ? "error" : base.status,
      error: error ?? base.error,
    });
  }
  return { providers };
}

// ---------------------------------------------------------------- chains

/**
 * A judgement's outcome is its terminal file, and there is exactly one. The status line inside it
 * is read the same tolerant way the loop driver reads an orchestration outcome, because an agent
 * writing `**Status:** converged` means the same thing as `status: converged`.
 */
function readJudgement(dir: string, id: string) {
  const files = (() => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  })();
  const terminal =
    files.find((f) => /-verdict\.md$/.test(f)) ||
    files.find((f) => /-verdict-handoff\.md$/.test(f)) ||
    files.find((f) => /-error\.md$/.test(f));
  const outcome = terminal
    ? terminal.includes("verdict-handoff")
      ? "handoff"
      : terminal.includes("error")
        ? "error"
        : "verdict"
    : "open";
  let status = "";
  if (terminal) {
    try {
      const text = readFileSync(path.join(dir, terminal), "utf8");
      const m = /^\s*(?:#{1,6}\s*)?(?:\*\*)?status(?:\*\*)?\s*[:：]\s*(?:\*\*|`)?([a-z-]+)/im.exec(
        text,
      );
      status = m ? m[1] : "";
    } catch {
      /* unreadable terminal file leaves the status blank rather than failing the listing */
    }
  }
  return {
    id,
    dir,
    outcome,
    status,
    rounds: listDirs(dir).filter((d) => /^round-\d+$/.test(d)).length,
    modifiedAt: iso(newestMtime(dir)),
  };
}

function readRun(dir: string, id: string) {
  let outcome = "open";
  const outcomeFile = path.join(dir, "outcome.md");
  if (existsSync(outcomeFile)) {
    try {
      const text = readFileSync(outcomeFile, "utf8");
      const m = /^\s*(?:#{1,6}\s*)?(?:\*\*)?status(?:\*\*)?\s*[:：]\s*(?:\*\*|`)?([a-z-]+)/im.exec(
        text,
      );
      outcome = m ? m[1] : "unknown";
    } catch {
      outcome = "unreadable";
    }
  }
  return {
    id,
    dir,
    outcome,
    tasks: listDirs(path.join(dir, "tasks")).length,
    modifiedAt: iso(newestMtime(dir)),
  };
}

export function listChainsImpl() {
  const names = new Set([...listDirs(judgementRoot()), ...listDirs(runRoot())]);
  const projects = [...names]
    .filter((n) => !n.startsWith("_"))
    .map((name) => {
      const jRoot = path.join(judgementRoot(), name);
      const rRoot = path.join(runRoot(), name);
      const judgements = listDirs(jRoot)
        .filter((d) => /^judgement-\d+$/.test(d))
        .map((d) => readJudgement(path.join(jRoot, d), d))
        .reverse();
      const runs = listDirs(rRoot)
        .filter((d) => /^run-\d+$/.test(d))
        .map((d) => readRun(path.join(rRoot, d), d))
        .reverse();
      const last = Math.max(newestMtime(jRoot, 2), newestMtime(rRoot, 2));
      return { name, judgements, runs, lastActivity: iso(last) };
    })
    .filter((p) => p.judgements.length > 0 || p.runs.length > 0)
    .sort((a, b) => b.lastActivity.localeCompare(a.lastActivity));
  return { projects };
}

// ---------------------------------------------------------------- delete

/**
 * Removes one judgement, one run, or a whole project.
 *
 * The caller's path is checked against what it claims to be rather than merely being inside a root:
 * a judgement or run directory sits two levels below its root, a project sits one, and nothing else
 * is accepted. Deleting a root would take every project with it, and deleting a round directory
 * would leave a judgement that no longer matches its own manifest — neither is something a listing
 * click should be able to reach.
 */
export function deleteChainImpl(target: string) {
  let resolved: string;
  try {
    resolved = assertReadable(target);
  } catch (e: any) {
    return { ok: false, error: e.message, removed: 0 };
  }

  const roots = [judgementRoot(), runRoot()].map((r) => path.resolve(r));
  const root = roots.find((r) => resolved.startsWith(r + path.sep));
  if (!root) {
    return { ok: false, error: "Only judgements and runs can be deleted here.", removed: 0 };
  }
  const rel = path.relative(root, resolved).split(path.sep).filter(Boolean);
  const isProject = rel.length === 1;
  const isChain = rel.length === 2 && /^(judgement|run)-\d+$/.test(rel[1]);
  if (!isProject && !isChain) {
    return {
      ok: false,
      error: `Refusing to delete ${rel.join("/") || "a root"} — expected a project, a judgement, or a run.`,
      removed: 0,
    };
  }
  if (!existsSync(resolved)) return { ok: false, error: "That is already gone.", removed: 0 };

  let removed = 0;
  const count = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) count(path.join(d, e.name));
      else removed++;
    }
  };
  try {
    count(resolved);
  } catch {
    /* counting is for the report, not the delete */
  }
  rmSync(resolved, { recursive: true, force: true });

  // A seat pin outlives the judgement it describes and would be reused by a new judgement of the
  // same number, silently pinning it to the deleted one's composition.
  if (isChain && root === path.resolve(judgementRoot())) {
    const pin = path.join(committeeHome(), "pins", rel[0], `${rel[1]}.json`);
    if (existsSync(pin)) rmSync(pin, { force: true });
  }
  // A project directory that is now empty on the other side too is worth taking with it, so a
  // deleted project does not linger as an empty shell in the listing.
  if (isProject) {
    for (const other of roots) {
      const twin = path.join(other, rel[0]);
      try {
        if (existsSync(twin) && readdirSync(twin).length === 0)
          rmSync(twin, { recursive: true, force: true });
      } catch {
        /* leave it */
      }
    }
    rmSync(path.join(committeeHome(), "pins", rel[0]), { recursive: true, force: true });
  }
  return { ok: true, error: null, removed };
}

// ---------------------------------------------------------------- artifacts

export function readArtifactImpl(target: string) {
  const resolved = assertReadable(target);
  const raw = readFileSync(resolved, "utf8");
  const truncated = raw.length > MAX_ARTIFACT_BYTES;
  return {
    path: resolved,
    text: truncated ? `${raw.slice(0, MAX_ARTIFACT_BYTES)}\n\n… truncated` : raw,
    truncated,
  };
}

export function listArtifactsImpl(dir: string) {
  const resolved = assertReadable(dir);
  const entries: { name: string; path: string; size: number }[] = [];
  const walk = (d: string, prefix: string, depth: number) => {
    let items;
    try {
      items = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of items.sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, e.name);
      const label = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (depth > 0) walk(p, label, depth - 1);
        continue;
      }
      // Sentinels are machinery, not reading material.
      if (e.name.endsWith(".done")) continue;
      let size = 0;
      try {
        size = statSync(p).size;
      } catch {
        /* ignore */
      }
      entries.push({ name: label, path: p, size });
    }
  };
  walk(resolved, "", 3);
  return { dir: resolved, entries };
}

// ---------------------------------------------------------------- directory browsing

/**
 * Folder names inside one directory.
 *
 * Deliberately not confined the way artifact reads are: the whole point is to reach a repository
 * anywhere on the machine. What keeps it narrow instead is that it returns names and never content,
 * and that a caller can only walk one level at a time from a directory it already named.
 */
export function listDirectoriesImpl(target?: string) {
  const start = target && target.trim() ? path.resolve(target) : homedir();
  const isRepo = (d: string) => {
    try {
      return existsSync(path.join(d, ".git"));
    } catch {
      return false;
    }
  };
  const parentOf = (d: string) => {
    const up = path.dirname(d);
    return up === d ? null : up;
  };

  let entries: { name: string; path: string; isRepo: boolean }[] = [];
  let error: string | null = null;
  try {
    entries = readdirSync(start, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => {
        const p = path.join(start, e.name);
        return { name: e.name, path: p, isRepo: isRepo(p) };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch (e: any) {
    // A directory that cannot be read is reported as itself rather than as a failure of the picker:
    // the browser stays where it is and says why, instead of jumping somewhere unexpected.
    error =
      e.code === "EACCES" || e.code === "EPERM"
        ? "This folder is not readable."
        : String(e.message ?? e);
  }
  return { path: start, parent: parentOf(start), isRepo: isRepo(start), error, entries };
}

// ---------------------------------------------------------------- loop

function resolveLoopRunner(): string | null {
  // Overridable for the same reason COMMITTEE_HOME is: the spawn-and-log path has to be testable
  // without starting a real chain, which costs tokens and tens of minutes.
  const override = process.env.COMMITTEE_LOOP_RUNNER;
  if (override) return existsSync(override) ? override : null;
  const candidates = [
    path.join(homedir(), ".claude", "skills", "arbiter-loop", "loop-run.mjs"),
    path.join(homedir(), ".codex", "skills", "arbiter-loop", "loop-run.mjs"),
    path.join(homedir(), ".agents", "skills", "arbiter-loop", "loop-run.mjs"),
  ];
  return candidates.find((c) => existsSync(c)) || null;
}

/**
 * Starts a chain and returns immediately.
 *
 * Detached on purpose: a chain runs for tens of minutes and must outlive both this RPC and the
 * plugin subprocess. Progress is read back from the filesystem by `listChainsImpl`, which is the
 * same way every other part of this system learns what happened.
 */
export function grillPreflightPrompt(input: {
  problemPath: string;
  repo: string;
  project: string;
  maxJudgements: number;
  iHaveAdhd: boolean;
}) {
  return [
    "Use the installed grill-me skill and its grilling dependency now; if the grill-me alias is not callable, read and follow the installed grilling SKILL.md directly. Interview the user about the problem file named below, including decisions the later implementation would need. Ask interview questions in your normal chat reply; do not call request_user_input_async or any other question tool. Ask questions only during this opening interview and wait for the user to confirm shared understanding.",
    `Problem file: ${input.problemPath}. Repository: ${input.repo}. Project: ${input.project}. Judgement cap: ${input.maxJudgements}.`,
    "Do not begin a judgement or start the loop until the user confirms the interview is complete. Then update the problem file with the agreed requirements and decisions, and follow the installed arbiter-loop skill's Route A as this conversation's first Arbiter. Use the problem file, repository, project, and cap above. Its adoption handoff starts the unattended driver after the first Committee verdict.",
    "After the opening interview, do not ask the user any further question in Committee, Orchestration, or a reopened judgement. Make and record an explicit assumption when needed.",
    input.iHaveAdhd
      ? "Read and follow the installed i-have-adhd/SKILL.md for your replies to the user as Arbiter. Do not pass it to Committee members, Finders, Implementers, or Reviewers; the driver configures future Orchestrators separately."
      : "Do not use i-have-adhd for this Arbiter conversation.",
    "Do not auto-use the base ponytail skill as Arbiter. Honor an explicit user request for a named ponytail-* skill within the analysis-only Arbiter role and never pass it to C1 or C2. Only Implementers receive Ponytail automatically later.",
  ].join(" ");
}

export async function startLoopImpl(
  input: {
    problem: string;
    repo: string;
    project: string;
    maxJudgements: number;
  },
  paseo: any,
  runnerOverride?: string,
) {
  const runner = runnerOverride ?? resolveLoopRunner();
  if (!runner) {
    return {
      ok: false,
      error: "loop-run.mjs not found in any provider skill home",
      project: input.project,
      problemPath: "",
      logPath: "",
      pid: null,
      preflight: false,
      agentId: null,
    };
  }
  const repo = path.resolve(input.repo);
  if (!existsSync(repo)) {
    return {
      ok: false,
      error: `repository not found: ${repo}`,
      project: input.project,
      problemPath: "",
      logPath: "",
      pid: null,
      preflight: false,
      agentId: null,
    };
  }
  // The same guard the runners apply: a path carrying a newline or a cmd.exe percent pair cannot
  // cross the command line safely, and failing here names the reason.
  const unsafe = (p: string) =>
    /[\r\n]/.test(p) || (process.platform === "win32" && p.includes("%"));
  if (unsafe(repo)) {
    return {
      ok: false,
      error: `repository path contains a character the command line cannot carry: ${repo}`,
      project: input.project,
      problemPath: "",
      logPath: "",
      pid: null,
      preflight: false,
      agentId: null,
    };
  }

  const settings = readSettingsImpl();
  if (settings.error) {
    return {
      ok: false,
      error: settings.error,
      project: input.project,
      problemPath: "",
      logPath: "",
      pid: null,
      preflight: false,
      agentId: null,
    };
  }
  const opening = settings.workflowSkills.loop.grillMe || settings.workflowSkills.committee.grillMe;
  const arbiter = opening ? settings.slots.find((slot) => slot.key === "arbiter") : null;
  if (opening && (!arbiter?.provider || !arbiter.model)) {
    return {
      ok: false,
      error: "Configure the Arbiter provider and model before starting Grill-me.",
      project: input.project,
      problemPath: "",
      logPath: "",
      pid: null,
      preflight: false,
      agentId: null,
    };
  }

  const dir = path.join(committeeHome(), "problems");
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const problemPath = path.join(dir, `${input.project}-${stamp}.md`);
  writeFileSync(problemPath, input.problem.endsWith("\n") ? input.problem : `${input.problem}\n`);

  if (opening) {
    const iHaveAdhd =
      settings.workflowSkills.loop.iHaveAdhd || settings.workflowSkills.committee.iHaveAdhd;
    try {
      const agent = await paseo.agents.create({
        config: {
          provider: `${arbiter!.provider}/${arbiter!.model}`,
          ...(arbiter!.mode ? { modeId: arbiter!.mode } : {}),
          ...(arbiter!.thinking ? { thinkingOptionId: arbiter!.thinking } : {}),
        },
        cwd: repo,
        title: `Grill-me → Arbiter Loop: ${input.project}`,
        prompt: grillPreflightPrompt({
          problemPath,
          repo,
          project: input.project,
          maxJudgements: input.maxJudgements,
          iHaveAdhd,
        }),
        labels: { project: input.project, stage: "grill-preflight" },
      });
      return {
        ok: true,
        error: null,
        project: input.project,
        problemPath,
        logPath: "",
        pid: null,
        preflight: true,
        agentId: agent.id,
      };
    } catch (error: any) {
      return {
        ok: false,
        error: `Grill-me agent could not start: ${error.message || error}`,
        project: input.project,
        problemPath,
        logPath: "",
        pid: null,
        preflight: false,
        agentId: null,
      };
    }
  }

  // Not `stdio: "ignore"`. The runner exits non-zero on a bad argument or an unreachable paseo
  // binary, and a detached child that dies silently would leave the surface reporting "started"
  // with nothing anywhere to say otherwise. The log is the only place that failure can surface.
  const logPath = problemPath.replace(/\.md$/, ".log");
  const logFd = openSync(logPath, "a");

  const child = spawn(
    process.execPath,
    [
      runner,
      "--problem",
      problemPath,
      "--repo",
      repo,
      "--project",
      input.project,
      "--max-judgements",
      String(input.maxJudgements),
    ],
    { detached: true, stdio: ["ignore", logFd, logFd], windowsHide: true },
  );
  child.unref();

  return {
    ok: true,
    error: null,
    project: input.project,
    problemPath,
    logPath,
    pid: child.pid ?? null,
    preflight: false,
    agentId: null,
  };
}
