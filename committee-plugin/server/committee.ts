// Backend for the Arbiter settings screen. Node lives only in this file.
//
// The only state is ~/.committee/config.json, the file the Committee and Orchestration runners read.
// The screen reads it whole and writes each save with a read-modify-write, so an edit made
// by hand between two saves is kept.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  EFFORTS,
  FAMILIES,
  MERGE_METHODS,
  PR_LANGUAGES,
  type Change,
  type ModelEntry,
  type SettingsView,
} from "../shared/rpc";

const expandHome = (p: string) =>
  p === "~" || p.startsWith("~/") || p.startsWith("~\\") ? path.join(homedir(), p.slice(1)) : p;

export const committeeHome = () =>
  path.resolve(expandHome(process.env.COMMITTEE_HOME || path.join(homedir(), ".committee")));

export const configFile = () =>
  process.env.COMMITTEE_CONFIG
    ? path.resolve(expandHome(process.env.COMMITTEE_CONFIG))
    : path.join(committeeHome(), "config.json");

type Json = Record<string, any>;

function readRaw(): { exists: boolean; raw: Json; error: string | null } {
  const file = configFile();
  if (!existsSync(file)) return { exists: false, raw: {}, error: null };
  try {
    const raw = JSON.parse(readFileSync(file, "utf8").replace(/^﻿/, ""));
    return { exists: true, raw: raw && typeof raw === "object" ? raw : {}, error: null };
  } catch (e) {
    return { exists: true, raw: {}, error: `${file} is not valid JSON: ${(e as Error).message}` };
  }
}

const DEFAULT_PROFILES: Record<string, string> = { c1: "Committee Seat 1", c2: "Committee Seat 2" };
const browserProfile = (raw: Json, seat: string): unknown => raw.browserProfiles?.[seat] ?? DEFAULT_PROFILES[seat];

/**
 * The same rules the runners enforce (committee/lib/config.mjs and orchestration/lib/config.mjs),
 * repeated because a plugin cannot import the skills. A save that would add a problem is refused, so
 * the screen can never leave a config the runners reject.
 */
// COMPAT(per-family-roles): configs before Skills PR 7 keyed checkers and auditors by
// family. The runners read the claude entry first, so the screen does too. Remove after 2027-03-01.
const single = (node: Json, key: string): unknown =>
  node?.[key] ?? node?.[`${key}s`]?.claude ?? node?.[`${key}s`]?.codex;

const COORDINATOR_ROLES = [
  ["coordinator", "Coordinator"],
  ["thread", "Thread"],
  ["arbiter", "Arbiter"],
  ["watcher", "Watcher"],
] as const;

export function problems(raw: Json): string[] {
  const out: string[] = [];
  const models: Json = raw.models && typeof raw.models === "object" ? raw.models : {};
  for (const [key, m] of Object.entries(models)) {
    if (!m || typeof m !== "object") {
      out.push(`model ${key} is not an object`);
      continue;
    }
    if (!FAMILIES.includes(m.family)) out.push(`model ${key}: family must be claude, codex or gemini`);
    if (typeof m.model !== "string" || !/^[A-Za-z0-9._:/[\]-]+$/.test(m.model))
      out.push(`model ${key}: the model name is missing or has characters a model name cannot have`);
    if (m.effort !== undefined && !EFFORTS.includes(m.effort))
      out.push(`model ${key}: reasoning must be one of ${EFFORTS.join(", ")}`);
    if (m.family === "claude" && m.fast) out.push(`model ${key}: Fast is not available for Claude models`);
    if (m.family === "gemini" && m.fast) out.push(`model ${key}: Fast is not available for Gemini models`);
    // agy keeps its sign-in in the system keyring, so a Gemini model has no folder to pick.
    if (m.family === "gemini" && m.home) out.push(`model ${key}: a folder is not available for Gemini models`);
    const efforts: unknown = m.efforts;
    if (efforts !== undefined && !(Array.isArray(efforts) && efforts.length && efforts.every((e) => EFFORTS.includes(String(e)))))
      out.push(`model ${key}: efforts must be a list of ${EFFORTS.join(", ")}`);
    else if (Array.isArray(efforts) && m.effort && !efforts.includes(m.effort))
      out.push(`model ${key}: reasoning must be one of ${efforts.join(", ")}`);
    if (m.auth !== undefined && !["subscription", "api"].includes(m.auth))
      out.push(`model ${key}: auth must be subscription or api`);
    if (m.cost !== undefined && !(typeof m.cost === "number" && m.cost >= 0))
      out.push(`model ${key}: cost must be a number of 0 or more`);
  }
  const familyOf = (ref: unknown, where: string): string | null => {
    // A role's own reasoning must be one its model takes (agy refuses any other).
    const allowed: unknown = ref && typeof ref === "object" ? models[(ref as Json).use]?.efforts : undefined;
    const own = ref && typeof ref === "object" ? (ref as Json).effort : undefined;
    if (own && Array.isArray(allowed) && !allowed.includes(own))
      out.push(`${where}: reasoning must be one of ${allowed.join(", ")}`);
    if (ref && typeof ref === "object" && typeof (ref as Json).use === "string") ref = (ref as Json).use;
    else if (ref && typeof ref === "object") return (ref as Json).family ?? null;
    if (typeof ref !== "string" || !models[ref]) {
      out.push(`${where} must be one of the models (${Object.keys(models).join(", ") || "none"})`);
      return null;
    }
    return models[ref].family ?? null;
  };
  familyOf(raw.seats?.c1, "Seat C1");
  familyOf(raw.seats?.c2, "Seat C2");
  // Picking a model never blocks: any family may hold any role.
  familyOf(single(raw, "checker"), "Checker");
  familyOf(single(raw, "auditor"), "Auditor");
  familyOf(raw.tester, "Tester");
  // The Writer is new: an older config without it is not a problem.
  if (raw.writer !== undefined && raw.writer !== null && raw.writer !== "") familyOf(raw.writer, "Writer");
  // The Watcher is optional: with none, nothing checks for hung agents.
  if (raw.watcher !== undefined && raw.watcher !== null && raw.watcher !== "") familyOf(raw.watcher, "Watcher");
  if (!["english", "korean"].includes(raw.reportLanguage ?? "english")) out.push("Report language must be English or Korean");
  const hs = raw.humanizerSkill ?? "";
  if (typeof hs !== "string" || (hs !== "" && !/^[\w:.-]+$/.test(hs)))
    out.push("Humanizer skill must be a skill name, or empty");
  const bp1 = browserProfile(raw, "c1");
  const bp2 = browserProfile(raw, "c2");
  if (typeof bp1 !== "string" || !bp1.trim() || typeof bp2 !== "string" || !bp2.trim())
    out.push("Both browser profiles must be set");
  else if (bp1 === bp2) out.push("The two seats need different browser profiles");
  const rounds = raw.maxRounds ?? 5;
  if (!Number.isInteger(rounds) || rounds < 3 || rounds > 10) out.push("Round cap must be 3 to 10");
  // The coordinator's roles are optional: none is filled in until Andy picks it on its card.
  for (const [key, label] of COORDINATOR_ROLES) {
    const ref = raw.coordinator?.[key];
    if (ref !== undefined && ref !== null && ref !== "") familyOf(ref, label);
  }
  // The Subagent card may be saved with no model (only its on/off): it then uses the Thread card's.
  if (subagentKey(raw)) familyOf(raw.coordinator.subagent, "Subagent");
  // The Group Chat seats are optional: an empty seat is not in the room.
  for (const seat of ["claude", "gpt", "third"]) {
    const ref = raw.groupChat?.[seat];
    if (ref !== undefined && ref !== null && ref !== "") familyOf(ref, `Group Chat ${seat} seat`);
    const color = raw.groupChat?.colors?.[seat];
    if (color !== undefined && color !== "" && !(typeof color === "string" && /^#[0-9A-Fa-f]{6}$/.test(color)))
      out.push(`Group Chat ${seat} colour must be a colour like #D97757, or empty`);
  }
  const andyColor = raw.groupChat?.colors?.andy;
  if (andyColor !== undefined && andyColor !== "" && !(typeof andyColor === "string" && /^#[0-9A-Fa-f]{6}$/.test(andyColor)))
    out.push("Group Chat colour of your bubbles must be a colour like #D97757, or empty");
  const o: Json | undefined = raw.orchestration;
  if (!o || typeof o !== "object") {
    out.push("There is no orchestration section yet: run the skills installer once to add it");
    return out;
  }
  familyOf(orchestrator(raw), "Orchestrator");
  familyOf(o.implementer, "Implementer");
  familyOf(o.reviewerA, "Reviewer A");
  familyOf(o.reviewerB, "Reviewer B");
  familyOf(o.merger, "Merger");
  if (o.watcher !== undefined && o.watcher !== null && o.watcher !== "") familyOf(o.watcher, "Watcher");
  const int = (v: unknown, lo: number, hi: number) => Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi;
  if (!int(o.handoffCap ?? 5, 1, 20)) out.push("Handoff cap must be 1 to 20");
  if (!int(o.parallel ?? 3, 1, 10)) out.push("Parallel tasks must be 1 to 10");
  if (typeof (o.baseBranch ?? "main") !== "string" || !/^[A-Za-z0-9._/-]+$/.test(o.baseBranch ?? "main"))
    out.push("Base branch must be a branch name");
  if (!MERGE_METHODS.includes(o.mergeMethod ?? "squash")) out.push(`Merge method must be one of ${MERGE_METHODS.join(", ")}`);
  if (!PR_LANGUAGES.includes(o.prLanguage ?? "english")) out.push("PR language must be english or korean");
  const h = o.humanizer ?? null;
  if (h !== null && (typeof h !== "string" || !/^[\w:.-]+$/.test(h))) out.push("Humanizer must be a skill name, or empty");
  return out;
}

const readJson = (file: string): Json | null => {
  try {
    return JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
};

// A JWT's claims, unverified: only the email and plan are read from it, never shown whole.
const jwtClaims = (token: unknown): Json => {
  try {
    const part = String(token).split(".")[1];
    return JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
  } catch {
    return {};
  }
};

const capital = (w: string) => (w ? w[0].toUpperCase() + w.slice(1) : w);

// ChatGPT plan ids read like "self_serve_business_prolite": shown as "Business Prolite".
const planName = (id: string) =>
  id
    .replace(/^self_serve_/, "")
    .split("_")
    .filter(Boolean)
    .map(capital)
    .join(" ");

// The email a Claude login belongs to, from Anthropic's OAuth profile endpoint: the same source
// Paseo's Usage panel uses (plugins/claude-usage-source). `.claude.json` keeps whichever email
// signed in there first and goes stale when the folder is reused for another login, so it is never
// used: with no answer (an expired token, no network) the label shows the plan alone. Answers are
// cached per token for five minutes; failures are not cached. The token never leaves this process
// otherwise.
const PROFILE_TTL_MS = 300_000;
const profileEmails = new Map<string, { at: number; email: Promise<string | null> }>();

function claudeEmail(token: string): Promise<string | null> {
  const id = createHash("sha256").update(token).digest("hex");
  const hit = profileEmails.get(id);
  if (hit && Date.now() - hit.at < PROFILE_TTL_MS) return hit.email;
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), 10_000);
  const email = fetch("https://api.anthropic.com/api/oauth/profile", {
    signal: stop.signal,
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "anthropic-beta": "oauth-2025-04-20" },
  })
    .then(async (r) => (r.ok ? ((await r.json()) as Json)?.account?.email ?? null : null))
    .catch(() => null)
    .finally(() => clearTimeout(timer));
  profileEmails.set(id, { at: Date.now(), email });
  email.then((e) => {
    if (!e) profileEmails.delete(id);
  });
  return email;
}

/**
 * The account a model runs on, read from the folder its sign-in lives in (its `home`, or the CLI's
 * default), as "Plan (email)". Two Claude logins can share one email on different plans, so the
 * plan always shows. Never returns a token or key.
 */
export async function accountOf(m: Json): Promise<string> {
  const home = typeof m?.home === "string" && m.home ? path.resolve(expandHome(m.home)) : null;
  if (m?.family === "claude") {
    if (m.auth === "api") return "Claude API";
    const dir = home ?? path.join(homedir(), ".claude");
    const oauth = readJson(path.join(dir, ".credentials.json"))?.claudeAiOauth;
    if (!oauth?.accessToken) return "Claude (not signed in)";
    const email = await claudeEmail(String(oauth.accessToken));
    const tier = /max_(\d+)x/i.exec(String(oauth?.rateLimitTier ?? ""));
    const plan = tier ? `Max ${tier[1]}x` : oauth?.subscriptionType ? capital(String(oauth.subscriptionType)) : "";
    return `Claude${plan ? ` ${plan}` : ""}${email ? ` (${email})` : ""}`;
  }
  if (m?.family === "codex") {
    if (m.auth === "api") return "Codex API";
    const auth = readJson(path.join(home ?? path.join(homedir(), ".codex"), "auth.json"));
    const idToken = auth?.tokens?.id_token;
    if (!idToken) return "ChatGPT (not signed in)";
    const claims = jwtClaims(idToken);
    const plan = claims["https://api.openai.com/auth"]?.chatgpt_plan_type;
    return `ChatGPT${plan ? ` ${planName(String(plan))}` : ""}${claims.email ? ` (${claims.email})` : ""}`;
  }
  return capital(String(m?.family ?? ""));
}

const accountIdOf = (m: Json): string => {
  const home = typeof m?.home === "string" && m.home ? path.resolve(expandHome(m.home)) : "";
  return `${m?.family ?? ""}:${m?.auth === "api" ? "api" : "subscription"}:${home.toLowerCase()}`;
};

// A role is a model's short name, or { use, effort, fast } with this role's own reasoning and Fast.
const role = (ref: unknown) =>
  typeof ref === "string"
    ? ref
    : ref && typeof ref === "object" && "use" in ref
      ? String((ref as Json).use ?? "")
      : ref
        ? "(written by hand)"
        : "";

/** The Subagent card's model, or "" when it has none of its own. */
function subagentKey(raw: Json): string {
  const ref = raw.coordinator?.subagent;
  return ref && typeof ref === "object" ? String((ref as Json).use ?? "") : role(ref);
}

// COMPAT(loop-lead): an older config names the Orchestrator as loop.lead; remove after 2027-03-01.
const orchestrator = (raw: Json): unknown => raw.orchestration?.orchestrator ?? raw.loop?.lead;

// Each role's permission when the config sets none; the same defaults the committee scripts use.
const PERMISSION_DEFAULTS: Record<string, string> = {
  "seats.c1": "auto",
  "seats.c2": "auto",
  checker: "read-only",
  auditor: "read-only",
  tester: "full",
  writer: "full",
  watcher: "full",
  "orchestration.orchestrator": "full",
  "orchestration.implementer": "full",
  "orchestration.reviewerA": "full",
  "orchestration.reviewerB": "full",
  "orchestration.merger": "read-only",
  "orchestration.watcher": "full",
  "coordinator.coordinator": "full",
  "coordinator.thread": "full",
  "coordinator.arbiter": "full",
  "coordinator.watcher": "full",
  "coordinator.subagent": "read-only",
  "groupChat.claude": "full",
  "groupChat.gpt": "full",
  "groupChat.third": "full",
};

type RoleOption = { key: string; effort: string; fast: boolean; permission: string };

// Every role's own reasoning, Fast and permission; a role without its own takes the model's.
function roleOptions(raw: Json): Record<string, RoleOption> {
  const models: Json = raw.models ?? {};
  const o: Json = raw.orchestration ?? {};
  const refs: Record<string, unknown> = {
    "seats.c1": raw.seats?.c1,
    "seats.c2": raw.seats?.c2,
    checker: single(raw, "checker"),
    auditor: single(raw, "auditor"),
    tester: raw.tester,
    writer: raw.writer,
    watcher: raw.watcher,
    "orchestration.orchestrator": orchestrator(raw),
    "orchestration.implementer": o.implementer,
    "orchestration.reviewerA": o.reviewerA,
    "orchestration.reviewerB": o.reviewerB,
    "orchestration.merger": o.merger,
    "orchestration.watcher": o.watcher,
    "coordinator.coordinator": raw.coordinator?.coordinator,
    "coordinator.thread": raw.coordinator?.thread,
    "coordinator.arbiter": raw.coordinator?.arbiter,
    "coordinator.watcher": raw.coordinator?.watcher,
    "coordinator.subagent": raw.coordinator?.subagent,
    "groupChat.claude": raw.groupChat?.claude,
    "groupChat.gpt": raw.groupChat?.gpt,
    "groupChat.third": raw.groupChat?.third,
  };
  const out: Record<string, RoleOption> = {};
  for (const [p, ref] of Object.entries(refs)) {
    const key = role(ref);
    const m: Json = models[key] ?? {};
    const own: Json = ref && typeof ref === "object" ? ref : {};
    out[p] = {
      key,
      effort: String(own.effort ?? m.effort ?? ""),
      fast: m.family === "codex" ? Boolean(own.fast ?? m.fast) : false,
      permission: String(own.permission || PERMISSION_DEFAULTS[p] || "read-only"),
    };
  }
  return out;
}

const color = (raw: Json, seat: string): string =>
  typeof raw.groupChat?.colors?.[seat] === "string" ? raw.groupChat.colors[seat] : "";

export async function readSettingsImpl(): Promise<SettingsView> {
  const { exists, raw, error } = readRaw();
  const entries = Object.entries((raw.models ?? {}) as Json);
  const accounts = await Promise.all(entries.map(([, m]) => accountOf(m)));
  const models: ModelEntry[] = entries.map(([key, m], i) => ({
    key,
    family: String(m?.family ?? ""),
    model: String(m?.model ?? ""),
    effort: String(m?.effort ?? ""),
    ...(Array.isArray(m?.efforts) ? { efforts: m.efforts.map(String) } : {}),
    fast: Boolean(m?.fast),
    auth: m?.auth === "api" ? "api" : "subscription",
    home: typeof m?.home === "string" ? m.home : "",
    account: accounts[i],
    accountId: accountIdOf(m),
    cost: typeof m?.cost === "number" ? m.cost : 0,
  }));
  const o: Json = raw.orchestration ?? {};
  return {
    file: configFile(),
    exists,
    error,
    problems: error ? [] : exists ? problems(raw) : ["There is no config yet: run the skills installer once"],
    models,
    roles: roleOptions(raw),
    committee: {
      c1: role(raw.seats?.c1),
      c2: role(raw.seats?.c2),
      checker: role(single(raw, "checker")),
      auditor: role(single(raw, "auditor")),
      tester: role(raw.tester),
      writer: role(raw.writer),
      watcher: role(raw.watcher),
      humanizerSkill: typeof raw.humanizerSkill === "string" ? raw.humanizerSkill : "",
      browserProfileC1: String(browserProfile(raw, "c1")),
      browserProfileC2: String(browserProfile(raw, "c2")),
      maxRounds: Number.isInteger(raw.maxRounds) ? raw.maxRounds : 5,
      assumeGrowth: raw.assumeGrowth !== false,
      researchMode: raw.researchMode === true,
      reportLanguage: raw.reportLanguage === "korean" ? "korean" : "english",
    },
    orchestration: {
      present: Boolean(raw.orchestration),
      orchestrator: role(orchestrator(raw)),
      implementer: role(o.implementer),
      reviewerA: role(o.reviewerA),
      reviewerB: role(o.reviewerB),
      merger: role(o.merger),
      watcher: role(o.watcher),
      crossReview: o.crossReview !== false,
      handoffCap: Number.isInteger(o.handoffCap) ? o.handoffCap : 5,
      parallel: Number.isInteger(o.parallel) ? o.parallel : 3,
      baseBranch: typeof o.baseBranch === "string" ? o.baseBranch : "main",
      mergeMethod: typeof o.mergeMethod === "string" ? o.mergeMethod : "squash",
      prLanguage: typeof o.prLanguage === "string" ? o.prLanguage : "english",
      humanizer: typeof o.humanizer === "string" ? o.humanizer : "",
    },
    coordinator: {
      coordinator: role(raw.coordinator?.coordinator),
      thread: role(raw.coordinator?.thread),
      arbiter: role(raw.coordinator?.arbiter),
      watcher: role(raw.coordinator?.watcher),
      subagent: subagentKey(raw),
      // On unless its card says off: the coordinator then calls no subagent.
      subagentOn: raw.coordinator?.subagent?.on !== false,
    },
    groupChat: {
      claude: role(raw.groupChat?.claude),
      gpt: role(raw.groupChat?.gpt),
      third: role(raw.groupChat?.third),
      colors: {
        claude: color(raw, "claude"),
        gpt: color(raw, "gpt"),
        third: color(raw, "third"),
        andy: color(raw, "andy"),
      },
    },
  };
}

// Only these places may be written: the screen never edits timeouts, folders or the launcher.
const WRITABLE = new Set([
  "seats.c1",
  "seats.c2",
  "checker",
  "auditor",
  "tester",
  "writer",
  "watcher",
  "humanizerSkill",
  "browserProfiles.c1",
  "browserProfiles.c2",
  "maxRounds",
  "assumeGrowth",
  "researchMode",
  "reportLanguage",
  "orchestration.orchestrator",
  "orchestration.implementer",
  "orchestration.reviewerA",
  "orchestration.reviewerB",
  "orchestration.merger",
  "orchestration.watcher",
  "orchestration.crossReview",
  "orchestration.handoffCap",
  "orchestration.parallel",
  "orchestration.baseBranch",
  "orchestration.mergeMethod",
  "orchestration.prLanguage",
  "orchestration.humanizer",
  "coordinator.coordinator",
  "coordinator.thread",
  "coordinator.arbiter",
  "coordinator.watcher",
  "coordinator.subagent",
  "groupChat.claude",
  "groupChat.gpt",
  "groupChat.third",
  "groupChat.colors.claude",
  "groupChat.colors.gpt",
  "groupChat.colors.third",
  "groupChat.colors.andy",
]);

function apply(raw: Json, change: Change): string | null {
  const parts = change.path.split(".");
  if (!WRITABLE.has(change.path)) return `${change.path} cannot be changed from this screen`;
  let node = raw;
  for (const p of parts.slice(0, -1)) {
    node[p] = node[p] && typeof node[p] === "object" ? { ...node[p] } : {};
    node = node[p];
  }
  const last = parts[parts.length - 1];
  node[last] = change.path === "orchestration.humanizer" && change.value === "" ? null : change.value;
  // Saving the single role retires the old per-family entry, so the runners read only the new one.
  if (["checker", "auditor"].includes(last)) delete node[`${last}s`];
  return null;
}

export function writeSettingsImpl(changes: Change[]): { ok: boolean; error: string | null } {
  const { exists, raw, error } = readRaw();
  if (error) return { ok: false, error };
  if (!exists) return { ok: false, error: "There is no config yet: run the skills installer once" };
  const before = new Set(problems(raw));
  const next: Json = JSON.parse(JSON.stringify(raw));
  for (const change of changes) {
    const refused = apply(next, change);
    if (refused) return { ok: false, error: refused };
  }
  const added = problems(next).filter((p) => !before.has(p));
  if (added.length) return { ok: false, error: added.join("; ") };
  const file = configFile();
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n");
  renameSync(tmp, file);
  return { ok: true, error: null };
}
