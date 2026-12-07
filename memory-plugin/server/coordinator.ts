// One coordinator per repo: the chat Andy talks to about that repo. This file opens it, lists the
// chats it started, and tells it when one of them stops. Node lives only here and in memory.ts.
//
// The coordinator itself follows the coordinator skill (rainxk2/Skills, coordinator/). Its files sit
// beside the repo's memory:
//   coordinator.md               its short-term memory: its threads and what is waiting on Andy
//   coordinator/heartbeat.json   which Paseo chat is the coordinator now (the Watcher keeps it)
// Their layout, and how a model on a card becomes a Paseo provider and mode, are the skill's
// (coordinator/lib/shortterm.mjs and paseo.mjs), repeated here because a plugin cannot import the
// skills. Change both together.

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { CoordinatorThread } from "../shared/rpc";
import { memoryFile, memoryHome, repoRoot } from "./memory";

type PaseoApi = PluginHandlerContext["paseo"];

/** On the coordinator chat, so its instructions follow it through a reopen or a replacement. */
export const COORDINATOR_LABEL = "arbiter-coordinator";

const folderOf = (repo: string) => path.dirname(memoryFile(repo));
const shortFile = (folder: string) => path.join(folder, "coordinator.md");
const jobDir = (folder: string) => path.join(folder, "coordinator");

function readJson(file: string): Record<string, unknown> | null {
  try {
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8").replace(/^﻿/, "")) : null;
  } catch {
    return null;
  }
}

// ---- the short-term memory ------------------------------------------------------------------------

interface Thread {
  id: string;
  agentId: string;
  title: string;
}
interface ShortTerm {
  repo: string;
  threads: Thread[];
  /** What is waiting on Andy, by thread id: the questions as the coordinator wrote them down. */
  waiting: Map<string, string[]>;
}

const THREAD = /^- \*\*(T\d+)\*\* `([^`]*)` (.*?) :: (.*?) _\(([a-z]+), (\d{4}-\d{2}-\d{2})\)_$/;
const WAITING = /^- \*\*(Q\d+)\*\* `([^`]*)` (.*?) _\((\d{4}-\d{2}-\d{2})\)_$/;

function parseShortTerm(text: string): ShortTerm {
  const st: ShortTerm = { repo: "", threads: [], waiting: new Map() };
  let section: "threads" | "waiting" | null = null;
  for (const raw of text.replace(/^﻿/, "").split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (line.startsWith("Repo: ")) st.repo = line.slice("Repo: ".length).trim();
    else if (line === "## Threads") section = "threads";
    else if (line === "## Waiting on Andy") section = "waiting";
    else if (/^#{1,3} /.test(line)) section = null;
    else if (section === "threads") {
      const m = THREAD.exec(line);
      if (m) st.threads.push({ id: m[1], agentId: m[2], title: m[3] });
    } else if (section === "waiting") {
      const m = WAITING.exec(line);
      if (m?.[2]) st.waiting.set(m[2], [...(st.waiting.get(m[2]) ?? []), m[3]]);
    }
  }
  return st;
}

// A turn ends often and the file changes rarely: parsed again only when it was written.
const parsed = new Map<string, { mtimeMs: number; st: ShortTerm }>();

function shortTerm(folder: string): ShortTerm | null {
  const file = shortFile(folder);
  try {
    const { mtimeMs } = statSync(file);
    const hit = parsed.get(file);
    if (hit?.mtimeMs === mtimeMs) return hit.st;
    const st = parseShortTerm(readFileSync(file, "utf8"));
    parsed.set(file, { mtimeMs, st });
    return st;
  } catch {
    return null;
  }
}

/** Every repo folder in the memory home that has a coordinator. */
function coordinatorFolders(): string[] {
  const home = memoryHome();
  try {
    return readdirSync(home, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(home, entry.name))
      .filter((folder) => existsSync(jobDir(folder)));
  } catch {
    return [];
  }
}

const coordinatorOf = (folder: string): string | null => {
  const id = readJson(path.join(jobDir(folder), "heartbeat.json"))?.agentId;
  return typeof id === "string" && id ? id : null;
};

// ---- the Coordinator card -------------------------------------------------------------------------

interface Spec {
  family: "claude" | "codex" | "gemini";
  model: string;
  home?: string;
  effort?: string;
  fast?: boolean;
  permission?: string;
  paseoProvider?: string;
  paseoMode?: string;
}

const expandHome = (p: string) =>
  p === "~" || p.startsWith("~/") || p.startsWith("~\\") ? path.join(homedir(), p.slice(1)) : p;

function settingsFile(): string {
  if (process.env.COMMITTEE_CONFIG) return path.resolve(expandHome(process.env.COMMITTEE_CONFIG));
  const home = process.env.COMMITTEE_HOME || path.join(homedir(), ".committee");
  return path.join(path.resolve(expandHome(home)), "config.json");
}

/** The model on the Coordinator card (Arbiter panel, Coordinator tab), or why there is none. */
function coordinatorSpec(): Spec | string {
  const pick = "Pick a model on the Coordinator card first: Arbiter, Coordinator tab.";
  const config = readJson(settingsFile());
  if (!config) return `The settings could not be read (${settingsFile()}).`;
  const ref = (config.coordinator as Record<string, unknown> | undefined)?.coordinator;
  if (!ref) return pick;
  const models = (config.models ?? {}) as Record<string, Partial<Spec>>;
  let spec: Partial<Spec>;
  if (typeof ref === "string") spec = { ...models[ref] };
  else {
    const role = ref as Partial<Spec> & { use?: string };
    spec = role.use ? { ...models[role.use] } : { ...role };
    if (role.use && role.effort) spec.effort = role.effort;
    if (role.use && role.fast !== undefined) spec.fast = role.fast;
    if (role.use && role.permission) spec.permission = role.permission;
  }
  if (!["claude", "codex", "gemini"].includes(String(spec.family)) || !spec.model) return pick;
  return spec as Spec;
}

const sameFolder = (p: string) => {
  const abs = path.resolve(expandHome(p));
  return process.platform === "win32" ? abs.toLowerCase() : abs;
};

const usualHome = (spec: Spec) =>
  path.join(homedir(), spec.family === "claude" ? ".claude" : ".codex");

/** The Paseo provider that runs on the same sign-in folder as the card's model. */
function paseoProvider(spec: Spec): string {
  if (spec.paseoProvider) return spec.paseoProvider;
  // Gemini models run in Paseo's Antigravity provider, which has one sign-in and no folder to match.
  if (spec.family === "gemini") return "antigravity";
  const key = spec.family === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME";
  const usual = sameFolder(usualHome(spec));
  const want = spec.home ? sameFolder(spec.home) : usual;
  const paseoHome = path.resolve(
    expandHome(process.env.PASEO_HOME || path.join(homedir(), ".paseo")),
  );
  const agents = readJson(path.join(paseoHome, "config.json"))?.agents as
    | {
        providers?: Record<
          string,
          { extends?: string; enabled?: boolean; env?: Record<string, string> }
        >;
      }
    | undefined;
  const providers = agents?.providers ?? {};
  const chain = (id: string) => {
    const out: string[] = [];
    for (let at: string | undefined = id; at && !out.includes(at); at = providers[at]?.extends) {
      out.push(at);
    }
    return out;
  };
  for (const id of Object.keys(providers)) {
    if (providers[id]?.enabled === false) continue;
    const ids = chain(id);
    if (!ids.includes(spec.family)) continue;
    const home = ids.map((x) => providers[x]?.env?.[key]).find(Boolean);
    if ((home ? sameFolder(home) : usual) === want) return id;
  }
  return spec.family;
}

/** The card's permission as a Paseo mode. A coordinator starts on full permission. */
function paseoMode(spec: Spec): string {
  if (spec.paseoMode) return spec.paseoMode;
  const level = spec.permission && spec.permission !== "auto" ? spec.permission : "full";
  if (spec.family === "claude") {
    return level === "read-only"
      ? "default"
      : level === "edit"
        ? "acceptEdits"
        : "bypassPermissions";
  }
  if (spec.family === "gemini") {
    return level === "read-only" ? "default" : level === "edit" ? "accept-edits" : "full-access";
  }
  return level === "full" ? "full-access" : "auto";
}

/** The coordinator skill, in the sign-in folder the model runs on. */
const skillDir = (spec: Spec) =>
  path.join(path.resolve(expandHome(spec.home || usualHome(spec))), "skills", "coordinator");

// Fast is a Codex provider option. A chat the skill starts through the `paseo` CLI cannot set one,
// so it carries this marker in its environment instead, and the create hook swaps it for the option.
export const FAST_MARKER = "ARBITER_FAST";
export const FAST = { service_tier: "fast" };

// ---- opening it -------------------------------------------------------------------------------------

/** What the coordinator chat is told on every open: its role and its whole skill, so both hold through a compaction. */
export function coordinatorNote(
  cwd: string,
  labels: Readonly<Record<string, string>>,
): string | null {
  if (!labels[COORDINATOR_LABEL]) return null;
  const spec = coordinatorSpec();
  if (typeof spec === "string") return null;
  const skill = skillDir(spec);
  const repo = path.resolve(cwd);
  const head = [
    `You are the coordinator of ${path.basename(repo)} (${repo}): the one chat Andy talks to about this repo.`,
  ];
  const run = `node "${path.join(skill, "coordinator.mjs")}" status --repo "${repo}"`;
  const text = skillText(skill);
  if (!text) {
    // No readable skill text: point at the file instead.
    return [
      ...head,
      `Your instructions are the coordinator skill: ${path.join(skill, "SKILL.md")}. Read that file before you answer your first message, and again right after this chat is compacted. Each time, then run: ${run}`,
      "Follow the skill exactly. You never change code yourself.",
    ].join("\n");
  }
  // The whole skill goes into the chat's instructions, read from disk on every open, so the chat
  // never depends on choosing to read the file and a changed skill reaches it on the next open.
  return [
    ...head,
    `Your instructions are the coordinator skill below, copied from ${path.join(skill, "SKILL.md")}. The skill's folder is ${skill}; its commands are: node "${path.join(skill, "coordinator.mjs")}" <command> --repo "${repo}".`,
    `Before you answer your first message, and again right after this chat is compacted, run: ${run}`,
    "Follow the skill exactly. You never change code yourself.",
    "",
    "<coordinator-skill>",
    text,
    "</coordinator-skill>",
  ].join("\n");
}

/** SKILL.md without its front matter, or null when it cannot be read. */
function skillText(skill: string): string | null {
  try {
    const raw = readFileSync(path.join(skill, "SKILL.md"), "utf8").replace(/^\uFEFF/, "");
    const body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").trim();
    return body || null;
  } catch {
    return null;
  }
}

async function isOpenable(paseo: PaseoApi, agentId: string): Promise<boolean> {
  try {
    const found = await paseo.agents.ref(agentId).refresh();
    return Boolean(found && !found.agent.archivedAt);
  } catch {
    return false;
  }
}

// Two presses in a row open one chat.
const opening = new Map<string, Promise<OpenResult>>();
interface OpenResult {
  ok: boolean;
  error: string | null;
  agentId: string | null;
}

export function openCoordinatorImpl(repoRootPath: string, paseo: PaseoApi): Promise<OpenResult> {
  const repo = path.resolve(repoRootPath);
  const running = opening.get(repo);
  if (running) return running;
  const run = open(repo, paseo)
    .catch((e): OpenResult => ({ ok: false, error: (e as Error).message, agentId: null }))
    .finally(() => opening.delete(repo));
  opening.set(repo, run);
  return run;
}

async function open(repo: string, paseo: PaseoApi): Promise<OpenResult> {
  const folder = folderOf(repo);
  const current = coordinatorOf(folder);
  if (current && (await isOpenable(paseo, current)))
    return { ok: true, error: null, agentId: current };
  const spec = coordinatorSpec();
  if (typeof spec === "string") return { ok: false, error: spec, agentId: null };
  const skill = skillDir(spec);
  if (!existsSync(path.join(skill, "coordinator.mjs"))) {
    return {
      ok: false,
      error: `The coordinator skill is not installed for this model's sign-in (${skill}). Install the skills first.`,
      agentId: null,
    };
  }
  const name = path.basename(repo);
  const agent = await paseo.agents.create({
    config: {
      provider: `${paseoProvider(spec)}/${spec.model}`,
      modeId: paseoMode(spec),
      ...(spec.effort ? { thinkingOptionId: spec.effort } : {}),
      ...(spec.family === "codex" && spec.fast ? { options: FAST } : {}),
    },
    cwd: repo,
    title: `Coordinator: ${name}`,
    labels: { [COORDINATOR_LABEL]: name },
  });
  // The files the skill's own commands keep from here on: who the coordinator is, and its repo.
  const dir = jobDir(folder);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, "heartbeat.json"),
    `${JSON.stringify({ at: new Date().toISOString(), agentId: agent.id, registry: null, name: null }, null, 2)}\n`,
  );
  writeFileSync(path.join(dir, "job.json"), `${JSON.stringify({ repo }, null, 2)}\n`);
  rmSync(path.join(dir, "watch-off"), { force: true });
  return { ok: true, error: null, agentId: agent.id };
}

// ---- the screen -------------------------------------------------------------------------------------

export async function coordinatorViewImpl(
  repoRootPath: string,
  paseo: PaseoApi,
): Promise<{ agentId: string | null; threads: CoordinatorThread[] }> {
  const folder = folderOf(path.resolve(repoRootPath));
  const current = coordinatorOf(folder);
  const agentId = current && (await isOpenable(paseo, current)) ? current : null;
  const st = shortTerm(folder);
  const threads = await Promise.all(
    (st?.threads ?? []).map(async (thread): Promise<CoordinatorThread> => {
      const questions = st?.waiting.get(thread.id) ?? [];
      let known = false;
      let working = false;
      try {
        const status = (await paseo.agents.ref(thread.agentId).refresh())?.agent.status;
        known = status !== undefined;
        working = status === "running" || status === "initializing";
      } catch {
        /* Paseo no longer knows the chat: it is not working, and there is nothing to open */
      }
      return {
        id: thread.id,
        title: thread.title,
        agentId: known ? thread.agentId : null,
        state: questions.length ? "needs-you" : working ? "working" : "done",
        questions,
      };
    }),
  );
  return { agentId, threads };
}

// ---- when a thread stops ------------------------------------------------------------------------------

type Outcome =
  | { kind: "completed" }
  | { kind: "failed"; error: { message: string } }
  | { kind: "canceled"; reason: string };

/**
 * A chat the coordinator started ended a turn: the coordinator is told, so no thread has to
 * remember to report in. The message waits for the coordinator's own turn to end.
 */
export async function threadStopped(
  agentId: string,
  outcome: Outcome,
  paseo: PaseoApi,
): Promise<void> {
  for (const folder of coordinatorFolders()) {
    const thread = shortTerm(folder)?.threads.find((t) => t.agentId === agentId);
    if (!thread) continue;
    const coordinator = coordinatorOf(folder);
    if (!coordinator || coordinator === agentId) return;
    const how =
      outcome.kind === "completed"
        ? "stopped: its turn ended"
        : outcome.kind === "failed"
          ? `stopped with an error (${outcome.error.message})`
          : "was stopped before its turn ended";
    await paseo.agents
      .ref(coordinator)
      .send(
        `Thread ${thread.id} ("${thread.title}") ${how}. Read what it said (thread last --id ${thread.id}), then do what section 4 of your skill says for a thread that stopped.`,
        { sourceAgentId: agentId },
      );
    return;
  }
}

/** Andy archived a coordinator chat: its Watcher stops, so nothing starts it again behind his back. */
export function coordinatorArchived(agentId: string): void {
  for (const folder of coordinatorFolders()) {
    if (coordinatorOf(folder) !== agentId) continue;
    writeFileSync(path.join(jobDir(folder), "watch-off"), `${new Date().toISOString()}\n`);
  }
}

// ---- a project removed from Paseo ---------------------------------------------------------------
// Paseo tells a plugin when a workspace is archived, not when a project is removed. So the memory
// home remembers the projects seen last time; a project missing from Paseo's list now was removed,
// and its coordinator's notes and threads are deleted, so a project added again starts with a new
// coordinator. The project memory itself stays. A project added again gets a new id, so the old one
// still counts as removed.

const projectsFile = () => path.join(memoryHome(), "projects.json");
let sweeping: Promise<void> | null = null;

/** Deletes the coordinator state of every project removed from Paseo since the last look. */
export function forgetRemovedProjects(paseo: PaseoApi): Promise<void> {
  sweeping ??= sweepProjects(paseo).finally(() => {
    sweeping = null;
  });
  return sweeping;
}

async function sweepProjects(paseo: PaseoApi): Promise<void> {
  const now: Record<string, string> = {};
  for (const p of (await paseo.projects.list()).projects) now[p.projectId] = p.projectRootPath;
  const known = readJson(projectsFile());
  // The first look only remembers: nothing is known to be removed yet.
  for (const [id, root] of Object.entries(known ?? {})) {
    if (!(id in now) && typeof root === "string") forgetCoordinator(root);
  }
  if (JSON.stringify(known) === JSON.stringify(now)) return;
  const file = projectsFile();
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, `${JSON.stringify(now, null, 2)}\n`);
  renameSync(`${file}.tmp`, file);
}

/** Deletes a repo's coordinator notes and folder. Its Watcher stops when the folder is gone. */
function forgetCoordinator(root: string): void {
  const folder = folderOf(repoRoot(root) ?? root);
  try {
    rmSync(jobDir(folder), { recursive: true, force: true });
    rmSync(shortFile(folder), { force: true });
    parsed.delete(shortFile(folder));
  } catch {
    // A file still open (a Watcher writing its log): the next look tries again.
  }
}
