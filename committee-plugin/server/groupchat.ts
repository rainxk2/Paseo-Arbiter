// Group Chat: Andy and up to three models (one Claude, one GPT, one from a third company) in one
// room per workspace folder. Everything that decides who answers and when a reply shows lives here,
// in code, never in a prompt:
//
//   - Andy's message with no @ goes to every seat in the room; @claude / @gpt / @<third> only to those.
//   - Every called model starts at the same moment and goes on the wait list. Each leaves the list
//     when its reply is finished. When the list is empty, all the replies post together. With one
//     model called the list empties as soon as it finishes, so its reply shows then.
//   - A model never answers another model. Every message in the room is queued for each seat that
//     did not write it, and handed to that model, marked "for reading", at the start of its next turn.
//   - A debate runs round after round, each round on the same wait list, until Andy stops it or
//     every model that answered a round ends its reply with the line [끝]. Then each model writes
//     a summary of what the models agreed on, and the debate stops. One model ending it is not enough.
//   - A model that crashes is restarted with the same message,
//     every time, and the wait list keeps waiting for it.
//
// The room is saved after every change in ~/.committee/groupchat/, so a daemon restart picks up a
// round that was running.

import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { modelName } from "../shared/models";
import { SEATS, type ChatMessage, type GroupChatView, type Seat } from "../shared/rpc";
import { committeeHome, configFile } from "./committee";

type PaseoApi = PluginHandlerContext["paseo"];
type Json = Record<string, any>;

/** How long one wait for a turn lasts before the next one. Not a limit: the wait goes on until the turn ends. */
const WAIT_SLICE_MS = 60_000;
/** A fresh model is told the room's earlier messages, up to this many. */
const RECAP_MESSAGES = 100;
/** The screen gets this many of the latest messages. */
const VIEW_MESSAGES = 300;

// ---- the seats on the Group Chat tab ------------------------------------------------------------

interface Spec {
  family: string;
  model: string;
  home?: string;
  effort?: string;
  fast?: boolean;
  permission?: string;
  paseoProvider?: string;
  paseoMode?: string;
}

interface SeatInfo {
  seat: Seat;
  name: string;
  handle: string;
  /** "Opus 5.5" */
  label: string;
  color: string;
  spec: Spec;
  /** Changes when the card changes: the seat then gets a new chat on the new model. */
  signature: string;
}

const capital = (w: string) => (w ? w[0].toUpperCase() + w.slice(1) : w);

const expandHome = (p: string) =>
  p === "~" || p.startsWith("~/") || p.startsWith("~\\") ? path.join(homedir(), p.slice(1)) : p;

function readJson(file: string): Json | null {
  try {
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8").replace(/^﻿/, "")) : null;
  } catch {
    return null;
  }
}

function seatName(seat: Seat, family: string): string {
  if (seat === "claude") return "Claude";
  if (seat === "gpt") return "GPT";
  return family === "gemini" ? "Gemini" : capital(family);
}

/** The colour Andy picked for his own bubbles, or "" for the theme's accent. */
function andyColor(): string {
  const color = (readJson(configFile()) ?? {}).groupChat?.colors?.andy;
  return typeof color === "string" ? color : "";
}

/** The seats with a model on their card, in seat order. An empty card leaves its seat out. */
function seatsInRoom(): SeatInfo[] {
  const config = readJson(configFile()) ?? {};
  const models: Json = config.models ?? {};
  const out: SeatInfo[] = [];
  for (const seat of SEATS) {
    const ref = config.groupChat?.[seat];
    if (!ref) continue;
    const role: Json = typeof ref === "string" ? { use: ref } : ref;
    const key = typeof role.use === "string" ? role.use : "";
    const m: Json | undefined = models[key];
    if (!m || typeof m.model !== "string") continue;
    const spec: Spec = {
      family: String(m.family ?? ""),
      model: m.model,
      home: typeof m.home === "string" && m.home ? m.home : undefined,
      effort: String(role.effort ?? m.effort ?? "") || undefined,
      fast: m.family === "codex" ? Boolean(role.fast ?? m.fast) : false,
      permission: String(role.permission || "full"),
      paseoProvider: m.paseoProvider,
      paseoMode: m.paseoMode,
    };
    const name = seatName(seat, spec.family);
    const color = config.groupChat?.colors?.[seat];
    out.push({
      seat,
      name,
      handle: name.toLowerCase(),
      label: modelName({ model: spec.model, key }),
      color: typeof color === "string" ? color : "",
      spec,
      signature: JSON.stringify(spec),
    });
  }
  return out;
}

// ---- how a card becomes a Paseo chat (the same rules as memory-plugin/server/coordinator.ts) ------

const sameFolder = (p: string) => {
  const abs = path.resolve(expandHome(p));
  return process.platform === "win32" ? abs.toLowerCase() : abs;
};

const usualHome = (spec: Spec) => path.join(homedir(), spec.family === "claude" ? ".claude" : ".codex");

/** The Paseo provider that runs on the same sign-in folder as the card's model. */
function paseoProvider(spec: Spec): string {
  if (spec.paseoProvider) return spec.paseoProvider;
  // Gemini models run in Paseo's Antigravity provider, which has one sign-in and no folder to match.
  if (spec.family === "gemini") return "antigravity";
  const key = spec.family === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME";
  const usual = sameFolder(usualHome(spec));
  const want = spec.home ? sameFolder(spec.home) : usual;
  const paseoHome = path.resolve(expandHome(process.env.PASEO_HOME || path.join(homedir(), ".paseo")));
  const providers: Record<string, { extends?: string; enabled?: boolean; env?: Record<string, string> }> =
    readJson(path.join(paseoHome, "config.json"))?.agents?.providers ?? {};
  const chain = (id: string) => {
    const ids: string[] = [];
    for (let at: string | undefined = id; at && !ids.includes(at); at = providers[at]?.extends) ids.push(at);
    return ids;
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

/** The card's permission as a Paseo mode. */
function paseoMode(spec: Spec): string {
  if (spec.paseoMode) return spec.paseoMode;
  const level = spec.permission && spec.permission !== "auto" ? spec.permission : "full";
  if (spec.family === "claude") {
    return level === "read-only" ? "default" : level === "edit" ? "acceptEdits" : "bypassPermissions";
  }
  if (spec.family === "gemini") {
    return level === "read-only" ? "default" : level === "edit" ? "accept-edits" : "full-access";
  }
  return level === "full" ? "full-access" : "auto";
}

function instructions(me: SeatInfo, room: SeatInfo[], debate?: { repo: string }): string {
  const others = room.filter((s) => s.seat !== me.seat).map((s) => `${s.name} (${s.label})`);
  if (debate) {
    return [
      `You are ${me.name} (${me.label}) in a debate${others.length ? ` with ${others.join(", ")}` : ""}. The coordinator of ${path.basename(debate.repo)} (${debate.repo}) started it because Andy asked the models to settle a question by debating it.`,
      "Each message you get shows who wrote what, as [Name] text. Andy's lines are the question as he asked it.",
      "You may read the repository to back your points. Change nothing in it.",
      "Your reply is posted to the debate exactly as you write it.",
    ].join("\n");
  }
  return [
    `You are ${me.name} (${me.label}) in a group chat with Andy${others.length ? ` and ${others.join(", ")}` : ""}.`,
    "Andy is the person. Each message you get shows who wrote what, as [Name] text.",
    "Messages from the other models are given to you so you know what they said. You answer Andy, not them, unless the message says it is a debate round.",
    "Your reply is posted to the chat exactly as you write it.",
  ].join("\n");
}

// ---- the room on disk ---------------------------------------------------------------------------

interface SeatState {
  agentId: string | null;
  signature: string;
  /** Messages this seat has not been handed yet, oldest first. */
  unseen: string[];
}

interface Turn {
  status: "writing" | "done";
  prompt: string;
  /** The messages the prompt hands over: a fresh chat is told everything else as a recap. */
  promptIds: string[];
  /** The prompt reached the chat: after a daemon restart the wait goes on without sending again. */
  sent: boolean;
  reply: string | null;
  label: string;
  /** What to send next instead of the whole prompt: Andy's message added while the seat answered. */
  next?: string;
  /** Goes up each time Andy adds a message mid-answer, so a wait that ends on an older turn goes on. */
  rev?: number;
}

interface Room {
  folder: string;
  messages: ChatMessage[];
  seats: Partial<Record<Seat, SeatState>>;
  /** summary: the last round of a debate, where every model wrote what the models agreed on. */
  round: { debate: boolean; summary?: boolean; order: Seat[]; turns: Partial<Record<Seat, Turn>> } | null;
  debate: { on: boolean; round: number };
  /** The Paseo workspace that holds every seat's chat, so the sidebar shows the room once. */
  workspaceId?: string | null;
  /**
   * A debate a coordinator (or one of its threads) started for Andy: its own room, its seats are
   * chats under that chat, it ends after maxRounds at the latest, and that chat is told the result.
   */
  debateRoom?: {
    id: string;
    parent: string;
    title: string;
    maxRounds: number;
    startedAt: string;
    endedAt: string | null;
  };
}

const roomFile = (folder: string) => {
  const id = createHash("sha256").update(sameFolder(folder)).digest("hex").slice(0, 10);
  const base = path.basename(folder).replace(/[^\w.-]+/g, "_") || "room";
  return path.join(committeeHome(), "groupchat", `${base}-${id}.json`);
};

const rooms = new Map<string, Room>();

/** A room's identity: its folder, or "debate:<id>" for a debate a coordinator started. */
const keyOf = (room: Room) => (room.debateRoom ? `debate:${room.debateRoom.id}` : sameFolder(room.folder));

const debateFile = (id: string) => path.join(committeeHome(), "groupchat", `debate-${id}.json`);

function load(folder: string): Room {
  const key = sameFolder(folder);
  const hit = rooms.get(key);
  if (hit) return hit;
  const saved = readJson(roomFile(folder)) as Room | null;
  const room: Room = saved?.messages
    ? { ...saved, folder }
    : { folder, messages: [], seats: {}, round: null, debate: { on: false, round: 0 } };
  rooms.set(key, room);
  return room;
}

function save(room: Room): void {
  const file = room.debateRoom ? debateFile(room.debateRoom.id) : roomFile(room.folder);
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(room, null, 2)}\n`);
  renameSync(tmp, file);
}

// ---- a project removed from Paseo ---------------------------------------------------------------
// Paseo tells a plugin when a workspace is archived, not when a project is removed. So the rooms
// file remembers the projects seen last time; a project missing from Paseo's list now was removed,
// and the rooms in its folder are deleted, so a project added again starts with an empty chat.
// A project added again gets a new id, so the old one still counts as removed.

const projectsFile = () => path.join(committeeHome(), "groupchat", "projects.json");
let sweeping: Promise<void> | null = null;

/** Deletes the rooms of every project removed from Paseo since the last look. */
export function forgetRemovedProjects(paseo: PaseoApi): Promise<void> {
  sweeping ??= sweepProjects(paseo).finally(() => {
    sweeping = null;
  });
  return sweeping;
}

async function sweepProjects(paseo: PaseoApi): Promise<void> {
  const now: Record<string, string> = {};
  for (const p of (await paseo.projects.list()).projects) now[p.projectId] = p.projectRootPath;
  const known = readJson(projectsFile()) as Record<string, unknown> | null;
  // The first look only remembers: nothing is known to be removed yet.
  for (const [id, root] of Object.entries(known ?? {})) {
    if (!(id in now) && typeof root === "string") forgetRooms(root);
  }
  if (JSON.stringify(known) === JSON.stringify(now)) return;
  const file = projectsFile();
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, `${JSON.stringify(now, null, 2)}\n`);
  renameSync(`${file}.tmp`, file);
}

/** Deletes every room in the folder `root` or below it, on disk and in memory. */
function forgetRooms(root: string): void {
  const dir = path.dirname(projectsFile());
  const top = sameFolder(root);
  const files = existsSync(dir) ? readdirSync(dir) : [];
  for (const name of files.filter((n) => n.endsWith(".json") && n !== "projects.json")) {
    const saved = readJson(path.join(dir, name));
    if (typeof saved?.folder !== "string") continue;
    const folder = sameFolder(saved.folder);
    if (folder !== top && !folder.startsWith(top + path.sep)) continue;
    rooms.delete(folder);
    rmSync(path.join(dir, name), { force: true });
  }
}
const seatState = (room: Room, seat: Seat): SeatState =>
  (room.seats[seat] ??= { agentId: null, signature: "", unseen: [] });

/** Adds a message and queues it for every seat in the room that did not write it. */
function post(room: Room, message: Omit<ChatMessage, "id" | "at">, inRoom: SeatInfo[]): ChatMessage {
  const full: ChatMessage = { ...message, id: randomUUID(), at: new Date().toISOString() };
  room.messages.push(full);
  for (const s of inRoom) if (s.seat !== full.from) seatState(room, s.seat).unseen.push(full.id);
  return full;
}

// ---- what a model is handed ---------------------------------------------------------------------

function line(m: ChatMessage, me: Seat): string {
  const who = m.from === "andy" ? "Andy" : m.from === me ? `You (${m.name})` : `${m.name} (${m.model})`;
  return `[${who}] ${m.text}`;
}

/** The line a model ends its debate reply with when it judges the debate finished. */
const END_MARK = "[끝]";

const endsDebate = (reply: string) => reply.trim().split("\n").at(-1)?.trim() === END_MARK;

function promptFor(room: Room, me: Seat, debate: boolean, summary = false): { prompt: string; ids: string[] } {
  const st = seatState(room, me);
  const byId = new Map(room.messages.map((m) => [m.id, m]));
  const unseen = st.unseen.map((id) => byId.get(id)).filter((m): m is ChatMessage => Boolean(m));
  st.unseen = [];
  const ids = unseen.map((m) => m.id);
  if (debate) {
    const head = summary && room.debateRoom
      ? "The debate is over. Write a short summary for Andy: what the models agreed on, and where they still disagree and why. Not your own conclusion. Do not end this reply with " +
        END_MARK +
        "."
      : summary
      ? "Every model ended the debate. Write a summary for Andy of what the models agreed on through the debate: the points you reached together, not your own conclusion. Do not end this reply with " +
        END_MARK +
        "."
      : room.debate.round === 1
        ? `${room.debateRoom ? "Andy asked the models to settle this by debating it." : "Andy started a debate between the models and is reading along."} Give your position on the topic.`
        : `Debate round ${room.debate.round}${room.debateRoom ? ` of at most ${room.debateRoom.maxRounds}` : ""}. ${room.debateRoom ? "" : "Andy is reading along. "}Reply to the other models' latest points: say where you agree, where you disagree and why.`;
    const parts = [head];
    if (!summary) {
      parts.push(
        "",
        `When you judge the debate finished, end your reply with a last line that is only ${END_MARK}. The debate stops only when every model ends its reply this way in the same round; otherwise it goes on.`,
      );
    }
    if (unseen.length) parts.push("", "Since your last turn:", ...unseen.map((m) => line(m, me)));
    return { ids, prompt: parts.join("\n") };
  }
  // The newest message from Andy is the one to answer; everything before it is for reading.
  let ask = -1;
  for (let i = unseen.length - 1; i >= 0; i--) {
    if (unseen[i].from === "andy") {
      ask = i;
      break;
    }
  }
  const before = ask >= 0 ? unseen.slice(0, ask) : unseen;
  const after = ask >= 0 ? unseen.slice(ask + 1) : [];
  const parts: string[] = [];
  if (before.length) parts.push("Earlier in the chat, for reading only:", ...before.map((m) => line(m, me)), "");
  if (ask >= 0) parts.push("Andy's message to you:", unseen[ask].text);
  if (after.length) parts.push("", "Also posted since, for reading only:", ...after.map((m) => line(m, me)));
  return { ids, prompt: parts.join("\n") };
}

function recap(room: Room, me: Seat, skip: Set<string>): string {
  const earlier = room.messages.filter((m) => !skip.has(m.id)).slice(-RECAP_MESSAGES);
  if (!earlier.length) return "";
  return ["The chat so far, for context:", ...earlier.map((m) => line(m, me)), "", ""].join("\n");
}

// ---- running a round ----------------------------------------------------------------------------

/** The seats whose wait is running in this process, so a resume never starts a second one. */
const running = new Set<string>();

async function openable(paseo: PaseoApi, agentId: string, workspaceId?: string): Promise<boolean> {
  try {
    const found = await paseo.agents.ref(agentId).refresh();
    if (!found || found.agent.archivedAt) return false;
    // A chat made before the room had its own workspace sits in a workspace of its own: replace it.
    return !workspaceId || found.agent.workspaceId === workspaceId;
  } catch {
    return false;
  }
}

/**
 * The room's own workspace, made once and reused. A chat created with only a folder gets a new
 * workspace of its own every time, which filled the sidebar with one "main" row per seat chat.
 * Seats start together, so the first call's promise is shared.
 */
const placing = new Map<string, Promise<string>>();

function roomWorkspace(paseo: PaseoApi, room: Room): Promise<string> {
  const key = sameFolder(room.folder);
  const busy = placing.get(key);
  if (busy) return busy;
  const run = (async () => {
    if (room.workspaceId) {
      const found = await paseo.workspaces
        .ref(room.workspaceId)
        .refresh()
        .catch(() => null);
      if (found && !found.archivingAt) return room.workspaceId;
    }
    const workspace = await paseo.workspaces.create({
      source: { kind: "directory", path: room.folder },
      title: "Group Chat",
    });
    room.workspaceId = workspace.id;
    save(room);
    return workspace.id;
  })().finally(() => placing.delete(key));
  placing.set(key, run);
  return run;
}

/** The seat's chat on the card's model: the one it has, or a new one told the chat so far. */
async function chatFor(
  paseo: PaseoApi,
  room: Room,
  info: SeatInfo,
  inRoom: SeatInfo[],
): Promise<{ agentId: string; fresh: boolean }> {
  const st = seatState(room, info.seat);
  const debate = room.debateRoom;
  if (debate) {
    // A debate's seats are chats under the chat that started it, in its folder: no workspace of their own.
    if (st.agentId && st.signature === info.signature && (await openable(paseo, st.agentId))) {
      return { agentId: st.agentId, fresh: false };
    }
    const { spec } = info;
    const agent = await paseo.agents.create({
      config: {
        provider: `${paseoProvider(spec)}/${spec.model}`,
        modeId: paseoMode(spec),
        ...(spec.effort ? { thinkingOptionId: spec.effort } : {}),
        ...(spec.family === "codex" && spec.fast ? { options: { service_tier: "fast" } } : {}),
        systemPrompt: instructions(info, inRoom, { repo: room.folder }),
      },
      cwd: room.folder,
      parent: debate.parent,
      title: `토론 ${info.name}: ${debate.title}`.slice(0, 120),
      labels: { "arbiter-debate": debate.id },
    });
    st.agentId = agent.id;
    st.signature = info.signature;
    save(room);
    return { agentId: agent.id, fresh: true };
  }
  const workspaceId = await roomWorkspace(paseo, room);
  if (st.agentId && st.signature === info.signature && (await openable(paseo, st.agentId, workspaceId))) {
    return { agentId: st.agentId, fresh: false };
  }
  const { spec } = info;
  const agent = await paseo.workspaces.ref(workspaceId).agents.create({
    config: {
      provider: `${paseoProvider(spec)}/${spec.model}`,
      modeId: paseoMode(spec),
      ...(spec.effort ? { thinkingOptionId: spec.effort } : {}),
      ...(spec.family === "codex" && spec.fast ? { options: { service_tier: "fast" } } : {}),
      systemPrompt: instructions(info, inRoom),
    },
    title: `Group Chat: ${info.name}`,
    labels: { "arbiter-groupchat": info.seat },
  });
  st.agentId = agent.id;
  st.signature = info.signature;
  save(room);
  return { agentId: agent.id, fresh: true };
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One seat's turn: runs until the model has a reply, restarting it as often as it takes. */
async function answer(paseo: PaseoApi, room: Room, seat: Seat): Promise<void> {
  const key = `${keyOf(room)}::${seat}`;
  if (running.has(key)) return;
  running.add(key);
  try {
    let failures = 0;
    for (;;) {
      const turn = room.round?.turns[seat];
      if (!turn || turn.status === "done") return;
      const inRoom = seatsInRoom();
      const info = inRoom.find((s) => s.seat === seat);
      try {
        if (!info) {
          // The card was emptied while it was answering: the seat leaves the wait list.
          turn.status = "done";
          turn.reply = null;
          save(room);
          later(paseo, room);
          return;
        }
        const { agentId, fresh } = await chatFor(paseo, room, info, inRoom);
        const chat = paseo.agents.ref(agentId);
        let result;
        const rev = turn.rev ?? 0;
        if (!turn.sent || fresh) {
          const text = fresh
            ? recap(room, seat, new Set(turn.promptIds)) + turn.prompt
            : (turn.next ?? turn.prompt);
          turn.sent = true;
          turn.next = undefined;
          turn.label = info.label;
          save(room);
          result = await chat.run(text, { timeoutMs: WAIT_SLICE_MS });
        } else {
          result = await chat.waitForFinish(WAIT_SLICE_MS);
        }
        while (result.status === "timeout" || result.status === "permission") {
          result = await chat.waitForFinish(WAIT_SLICE_MS);
        }
        // Andy added a message while this turn ran: the answer to wait for is the new turn's.
        if ((turn.rev ?? 0) !== rev) continue;
        if (result.status === "error") throw new Error(result.error ?? "the turn failed");
        turn.reply = (result.lastMessage ?? "").trim();
        turn.status = "done";
        save(room);
        later(paseo, room);
        return;
      } catch (e) {
        // Crashed: the same message goes to the model again, every time.
        failures++;
        const st = seatState(room, seat);
        if (st.agentId) {
          try {
            await paseo.agents.ref(st.agentId).reload();
          } catch {
            st.agentId = null;
          }
        }
        turn.sent = false;
        save(room);
        console.error(`[groupchat] ${seat} failed (${(e as Error).message}); restarting`);
        await pause(Math.min(60_000, 5_000 * failures));
      }
    }
  } finally {
    running.delete(key);
  }
}

/**
 * Checks the wait list once this seat's wait has let go of its key, so the next debate round can
 * start this seat again right away instead of skipping it.
 */
function later(paseo: PaseoApi, room: Room): void {
  setImmediate(() => finishIfDone(paseo, room));
}

/** The wait list is empty: every reply posts together, in seat order, then a debate goes on. */
function finishIfDone(paseo: PaseoApi, room: Room): void {
  const round = room.round;
  if (!round || round.order.some((s) => round.turns[s]?.status !== "done")) return;
  const inRoom = seatsInRoom();
  for (const seat of round.order) {
    const turn = round.turns[seat]!;
    if (turn.reply === null) continue;
    const name = inRoom.find((s) => s.seat === seat)?.name ?? seatName(seat, seat);
    post(
      room,
      { from: seat, name, model: turn.label, text: turn.reply || "(빈 답변)", debate: round.debate },
      inRoom,
    );
  }
  room.round = null;
  if (round.summary) room.debate.on = false;
  if (round.summary && room.debateRoom && !room.debateRoom.endedAt) {
    room.debateRoom.endedAt = new Date().toISOString();
    save(room);
    void debateEnded(paseo, room, round);
    return;
  }
  save(room);
  if (!room.debate.on) return;
  // Every model that answered ended its reply with the end mark: each writes what they agreed on, then the debate stops.
  const replies = round.order.map((s) => round.turns[s]!.reply).filter((r): r is string => r !== null);
  const lastRound = Boolean(room.debateRoom && room.debate.round >= room.debateRoom.maxRounds);
  const allEnded = round.debate && ((replies.length >= 2 && replies.every(endsDebate)) || lastRound);
  startRound(paseo, room, inRoom.map((s) => s.seat), true, allEnded);
}

function startRound(paseo: PaseoApi, room: Room, called: Seat[], debate: boolean, summary = false): void {
  if (debate && !summary) room.debate.round++;
  const turns: Partial<Record<Seat, Turn>> = {};
  const labels = new Map(seatsInRoom().map((s) => [s.seat, s.label]));
  for (const seat of called) {
    const { prompt, ids } = promptFor(room, seat, debate, summary);
    turns[seat] = {
      status: "writing",
      prompt,
      promptIds: ids,
      sent: false,
      reply: null,
      label: labels.get(seat) ?? "",
    };
  }
  room.round = summary ? { debate, summary, order: called, turns } : { debate, order: called, turns };
  save(room);
  // Every called model starts now, at the same moment.
  for (const seat of called) void answer(paseo, room, seat);
}

/** After a daemon restart: the waits of a round that was running carry on. */
function resume(paseo: PaseoApi, room: Room): void {
  const round = room.round;
  if (!round) return;
  for (const seat of round.order) if (round.turns[seat]?.status === "writing") void answer(paseo, room, seat);
  finishIfDone(paseo, room);
}

// ---- the RPCs -----------------------------------------------------------------------------------

/** The seats an @ names, or null when the message names none. */
function mentioned(text: string, inRoom: SeatInfo[]): { called: Seat[]; unknown: string[] } | null {
  const handles = [...text.matchAll(/(?:^|[^\w@])@([A-Za-z][\w-]*)/g)].map((m) => m[1].toLowerCase());
  if (!handles.length) return null;
  const known = new Map<string, Seat>();
  for (const s of inRoom) known.set(s.handle, s.seat);
  // "@claude" and "@gpt" always mean those seats, whatever they are named.
  known.set("claude", "claude");
  known.set("gpt", "gpt");
  const called = SEATS.filter((seat) => handles.some((h) => known.get(h) === seat));
  const unknown = handles.filter((h) => !known.has(h));
  return { called, unknown };
}

export function groupChatViewImpl(folder: string, paseo: PaseoApi): GroupChatView {
  const room = load(folder);
  resume(paseo, room);
  const inRoom = seatsInRoom();
  return {
    seats: inRoom.map(({ seat, name, handle, label, color }) => ({ seat, name, handle, model: label, color })),
    messages: room.messages.slice(-VIEW_MESSAGES),
    round: room.round
      ? {
          debate: room.round.debate,
          waiting: room.round.order.map((seat) => ({
            seat,
            status: room.round!.turns[seat]?.status ?? "writing",
          })),
        }
      : null,
    debate: room.debate.on,
    andyColor: andyColor(),
    error: inRoom.length ? null : "No model is picked yet: pick them on the Group Chat tab in Arbiter.",
  };
}

type Result = { ok: boolean; error: string | null };

/**
 * Andy wrote while the models were still answering. Every seat on the wait list gets the new
 * message on top of the one it was answering: a seat still writing is interrupted and handed the
 * new message (its chat already holds the earlier one); a seat that had finished, with its reply
 * not shown yet, answers again with both in mind. The replies still post together.
 */
function addToRound(paseo: PaseoApi, room: Room, message: ChatMessage): void {
  const round = room.round!;
  const added = `Andy added a message while you were answering. Answer his earlier message and this one together:\n${message.text}`;
  for (const seat of round.order) {
    const turn = round.turns[seat];
    if (!turn) continue;
    const st = seatState(room, seat);
    st.unseen = st.unseen.filter((id) => id !== message.id);
    turn.prompt = `${turn.prompt}\n\n${added}`;
    turn.promptIds = [...turn.promptIds, message.id];
    turn.rev = (turn.rev ?? 0) + 1;
    const writing = turn.status === "writing" && turn.sent && st.agentId;
    turn.status = "writing";
    turn.reply = null;
    if (writing) {
      // Sending to a running chat interrupts its turn and starts one with the new message.
      turn.next = undefined;
      void paseo.agents
        .ref(st.agentId!)
        .send(added)
        .catch(() => {
          // Not delivered: the seat's own loop sends it again.
          turn.sent = false;
          turn.next = added;
          save(room);
        });
    } else {
      turn.sent = false;
      turn.next = added;
    }
  }
  save(room);
  for (const seat of round.order) void answer(paseo, room, seat);
}

export function groupChatSendImpl(folder: string, text: string, paseo: PaseoApi): Result {
  const room = load(folder);
  const inRoom = seatsInRoom();
  if (!inRoom.length) return { ok: false, error: "No model is picked yet: pick them on the Group Chat tab in Arbiter." };
  const body = text.trim();
  if (!body) return { ok: false, error: "The message is empty." };
  const at = mentioned(body, inRoom);
  const inRoomSeats = new Set(inRoom.map((s) => s.seat));
  if (at?.called.some((s) => !inRoomSeats.has(s))) {
    const missing = at.called.filter((s) => !inRoomSeats.has(s));
    return { ok: false, error: `Not in this room: ${missing.join(", ")}. Pick a model on its card first.` };
  }
  const full = post(room, { from: "andy", name: "", model: "", text: body, debate: room.debate.on }, inRoom);
  if (room.round && !room.round.debate && !room.debate.on) {
    addToRound(paseo, room, full);
    return { ok: true, error: null };
  }
  save(room);
  // In a debate Andy's message goes into the next round, which every model answers.
  if (room.debate.on) {
    if (!room.round) startRound(paseo, room, inRoom.map((s) => s.seat), true);
    return { ok: true, error: null };
  }
  const called = at?.called.length ? at.called : inRoom.map((s) => s.seat);
  startRound(paseo, room, called, false);
  return { ok: true, error: null };
}

/**
 * The stop button: every answer still being written is interrupted and dropped, replies already
 * finished post as usual, and a debate ends.
 */
export function groupChatStopImpl(folder: string, paseo: PaseoApi): Result {
  const room = load(folder);
  room.debate.on = false;
  const round = room.round;
  if (round) {
    for (const seat of round.order) {
      const turn = round.turns[seat];
      if (!turn || turn.status === "done") continue;
      turn.rev = (turn.rev ?? 0) + 1;
      turn.status = "done";
      turn.reply = null;
      turn.next = undefined;
      const agentId = seatState(room, seat).agentId;
      // Reopening the chat interrupts its running turn.
      if (agentId) void paseo.agents.ref(agentId).reload().catch(() => {});
    }
  }
  save(room);
  finishIfDone(paseo, room);
  return { ok: true, error: null };
}

export function groupChatDebateImpl(folder: string, on: boolean, text: string, paseo: PaseoApi): Result {
  const room = load(folder);
  const inRoom = seatsInRoom();
  if (!on) {
    // The round that is running still posts; no new round starts.
    room.debate.on = false;
    save(room);
    return { ok: true, error: null };
  }
  if (inRoom.length < 2) return { ok: false, error: "A debate needs at least two models in the room." };
  room.debate = { on: true, round: 0 };
  const body = text.trim();
  if (body) post(room, { from: "andy", name: "", model: "", text: body, debate: true }, inRoom);
  save(room);
  // A round already running finishes first; the debate starts when its replies post.
  if (!room.round) startRound(paseo, room, inRoom.map((s) => s.seat), true);
  return { ok: true, error: null };
}

// ---- a debate a coordinator started -----------------------------------------------------------------
// Andy says "토론해서 정해" (or presses /debate) in a coordinator chat or one of its threads; that chat
// calls the start_debate tool. The debate gets a room of its own, its seats are chats under that
// chat, and it ends when every model ends a round with [끝] or after MAX_DEBATE_ROUNDS. Then each
// model writes what they agreed on and where they disagree, the chat that started it is told, and
// the seat chats are put away. The room file keeps the whole debate for the Coordinator screen.

export const MAX_DEBATE_ROUNDS = 5;

export async function startDebateImpl(
  paseo: PaseoApi,
  input: { parent: string; folder: string; title: string; topic: string },
): Promise<{ ok: boolean; error: string | null; id: string | null }> {
  const inRoom = seatsInRoom();
  if (inRoom.length < 2) {
    return { ok: false, error: "A debate needs at least two models: Andy picks them on the Group Chat tab in Arbiter.", id: null };
  }
  const id = `${Date.now().toString(36)}${randomUUID().slice(0, 4)}`;
  const room: Room = {
    folder: input.folder,
    messages: [],
    seats: {},
    round: null,
    debate: { on: true, round: 0 },
    debateRoom: {
      id,
      parent: input.parent,
      title: input.title.trim() || input.topic.trim().split("\n")[0].slice(0, 60),
      maxRounds: MAX_DEBATE_ROUNDS,
      startedAt: new Date().toISOString(),
      endedAt: null,
    },
  };
  rooms.set(keyOf(room), room);
  post(room, { from: "andy", name: "", model: "", text: input.topic.trim(), debate: true }, inRoom);
  save(room);
  startRound(paseo, room, inRoom.map((s) => s.seat), true);
  return { ok: true, error: null, id };
}

async function debateEnded(paseo: PaseoApi, room: Room, round: NonNullable<Room["round"]>): Promise<void> {
  const debate = room.debateRoom!;
  const summaries = round.order
    .map((seat) => {
      const turn = round.turns[seat];
      const name = seatsInRoom().find((s) => s.seat === seat)?.name ?? seat;
      return turn?.reply ? `[${name} (${turn.label})]\n${turn.reply}` : null;
    })
    .filter(Boolean);
  const text = [
    `The debate "${debate.title}" ended after ${room.debate.round} round${room.debate.round === 1 ? "" : "s"}${room.debate.round >= debate.maxRounds ? " (its last round)" : ""}. Each model's summary:`,
    "",
    ...summaries.flatMap((s) => [s as string, ""]),
    "Tell Andy, short, as your skill says: 합의한 것 (what they agreed on), 갈리는 것 (where they still disagree, and why), and your own 추천. Add that the whole debate opens from its row on the Coordinator screen.",
  ].join("\n");
  const seatIds = Object.values(room.seats)
    .map((s) => s?.agentId)
    .filter((x): x is string => Boolean(x));
  try {
    await paseo.agents.ref(debate.parent).send(text, seatIds[0] ? { sourceAgentId: seatIds[0] } : undefined);
  } catch (e) {
    console.error(`[groupchat] debate ${debate.id}: could not tell ${debate.parent} (${(e as Error).message})`);
  }
  // The debate's chats are put away; the room file keeps every message.
  for (const agentId of seatIds) await paseo.agents.ref(agentId).archive().catch(() => {});
}

/** Stops a running debate early: no new round starts, and the summary round runs. */
export function stopDebateImpl(paseo: PaseoApi, id: string): { ok: boolean; error: string | null } {
  const room = loadDebate(id);
  if (!room) return { ok: false, error: `There is no debate ${id}.` };
  if (room.debateRoom?.endedAt) return { ok: true, error: null };
  room.debateRoom!.maxRounds = Math.min(room.debateRoom!.maxRounds, room.debate.round);
  save(room);
  if (!room.round) startRound(paseo, room, seatsInRoom().map((s) => s.seat), true, true);
  return { ok: true, error: null };
}

function loadDebate(id: string): Room | null {
  if (!/^[a-z0-9]+$/.test(id)) return null;
  const hit = rooms.get(`debate:${id}`);
  if (hit) return hit;
  const saved = readJson(debateFile(id)) as Room | null;
  if (!saved?.debateRoom) return null;
  rooms.set(`debate:${id}`, saved);
  return saved;
}

/** After a daemon restart: every debate that was running carries on. */
export function resumeDebates(paseo: PaseoApi): void {
  const dir = path.join(committeeHome(), "groupchat");
  for (const name of existsSync(dir) ? readdirSync(dir) : []) {
    const m = /^debate-([a-z0-9]+)\.json$/.exec(name);
    if (!m) continue;
    const room = loadDebate(m[1]);
    if (room && !room.debateRoom?.endedAt) resume(paseo, room);
  }
}

// ---- debate requests from the coordinator skill ----------------------------------------------------
// The coordinator (or a thread) runs `coordinator.mjs debate start|stop`, which leaves a request file
// here. Plugin code gets Paseo only inside a hook, so the request is carried out when a turn ends:
// the asking chat's own turn ends right after it, so the debate starts then.

const requestsDir = () => path.join(committeeHome(), "groupchat", "requests");

let taking = false;

export async function takeDebateRequests(paseo: PaseoApi): Promise<void> {
  const dir = requestsDir();
  if (taking || !existsSync(dir)) return;
  taking = true;
  try {
    for (const name of readdirSync(dir).filter((n) => n.endsWith(".json")).sort()) {
      const file = path.join(dir, name);
      const req = readJson(file);
      // Taken first, so a second hook never starts the same debate twice.
      rmSync(file, { force: true });
      if (!req || typeof req.parent !== "string") continue;
      if (typeof req.stop === "string") {
        const id = req.stop === "latest" ? latestDebateOf(req.parent) : req.stop;
        const res = id ? stopDebateImpl(paseo, id) : { ok: false, error: "no debate of yours is running" };
        if (!res.ok) await tell(paseo, req.parent, `The debate could not be stopped: ${res.error}`);
        continue;
      }
      const res = await startDebateImpl(paseo, {
        parent: req.parent,
        folder: String(req.folder ?? ""),
        title: String(req.title ?? ""),
        topic: String(req.topic ?? ""),
      }).catch((e) => ({ ok: false, error: (e as Error).message, id: null }));
      if (!res.ok) await tell(paseo, req.parent, `The debate "${req.title ?? ""}" did not start: ${res.error}. Tell Andy.`);
    }
  } finally {
    taking = false;
  }
}

const tell = (paseo: PaseoApi, agentId: string, text: string) =>
  paseo.agents
    .ref(agentId)
    .send(text)
    .catch(() => {});

/** The newest debate a chat started that is still running. */
function latestDebateOf(parent: string): string | null {
  const dir = path.join(committeeHome(), "groupchat");
  let best: { id: string; at: string } | null = null;
  for (const name of existsSync(dir) ? readdirSync(dir) : []) {
    const m = /^debate-([a-z0-9]+).json$/.exec(name);
    const room = m ? loadDebate(m[1]) : null;
    const d = room?.debateRoom;
    if (!d || d.parent !== parent || d.endedAt) continue;
    if (!best || d.startedAt > best.at) best = { id: d.id, at: d.startedAt };
  }
  return best?.id ?? null;
}
