// What the Coordinator screen shows: one row per thread, run and debate the coordinator started,
// the chats under each row (Committee members, Orchestration workers, debate seats), and the text
// of any of them to read inside the screen.
//
// Members are found by Paseo's parent label: a run started from a Paseo chat starts its members as
// chats under the chat that runs it (Skills, committee/lib/launch.mjs, runNested). Debates live in
// the Group Chat plugin's files: ~/.committee/groupchat/debate-<id>.json (committee-plugin,
// server/groupchat.ts). Their layout is repeated here because one plugin cannot import another.

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type {
  ChatLine,
  CoordinatorMember,
  CoordinatorThread,
  MemberState,
  RowKind,
} from "../shared/rpc";
import { coordinatorOf, folderOf, isOpenable, shortTerm } from "./coordinator";

type PaseoApi = PluginHandlerContext["paseo"];
type Json = Record<string, any>;

const PARENT_LABEL = "paseo.parent-agent-id";

const capital = (w: string) => (w ? w[0].toUpperCase() + w.slice(1) : w);

/** "claude-opus-5-5" is Opus 5.5, "gpt-6.2-astra" Astra 6.2, "gemini-4-carbon" Gemini 4 Carbon. */
export function modelName(model: string | null | undefined): string {
  if (!model) return "";
  const m = model.replace(/\[.*\]$/, "");
  const claude = /^claude-([a-z]+)-(\d+)(?:-(\d+))?(?:-\d{8})?$/.exec(m);
  if (claude) return `${capital(claude[1])} ${claude[2]}.${claude[3] ?? "0"}`;
  const gpt = /^gpt-(\d+)(?:\.(\d+))?-([a-z]+)$/.exec(m);
  if (gpt) return `${capital(gpt[3])} ${gpt[1]}.${gpt[2] ?? "0"}`;
  const gemini = /^gemini-(\d+(?:\.\d+)?)-([a-z]+)$/.exec(m);
  if (gemini) return `Gemini ${gemini[1]} ${capital(gemini[2])}`;
  return capital(m);
}

interface Snapshot {
  id: string;
  title: string | null;
  model: string | null;
  status: string;
  pendingPermissions?: unknown[];
  requiresAttention?: boolean;
  archivedAt?: string | null;
  labels?: Record<string, string>;
}

function stateOf(agent: Snapshot): MemberState {
  if (agent.pendingPermissions?.length) return "needs-you";
  if (agent.status === "running" || agent.status === "initializing") return "working";
  if (agent.status === "error") return "error";
  return "done";
}

/** The chats directly under one chat, oldest first. */
async function children(paseo: PaseoApi, parent: string): Promise<Snapshot[]> {
  try {
    const res = await paseo.agents.list({
      filter: { labels: { [PARENT_LABEL]: parent }, includeBackground: true },
      includeBackground: true,
      page: { limit: 100 },
    });
    return res.entries
      .map((e) => e.agent as unknown as Snapshot)
      .filter((a) => !a.archivedAt)
      .reverse();
  } catch {
    return [];
  }
}

/** The chats under a row, and the chats under those (a Loop's Orchestrator runs workers). */
async function membersOf(paseo: PaseoApi, agentId: string): Promise<CoordinatorMember[]> {
  const out: CoordinatorMember[] = [];
  for (const child of await children(paseo, agentId)) {
    out.push(member(child, 1));
    for (const grand of await children(paseo, child.id)) out.push(member(grand, 2));
  }
  return out;
}

const member = (a: Snapshot, depth: number): CoordinatorMember => ({
  agentId: a.id,
  name: a.title || "Chat",
  model: modelName(a.model),
  state: stateOf(a),
  depth,
});

const KINDS: readonly string[] = ["chat", "committee", "orchestration", "loop"];

// ---- debates --------------------------------------------------------------------------------------

const groupChatDir = () =>
  path.join(
    path.resolve(process.env.COMMITTEE_HOME || path.join(homedir(), ".committee")),
    "groupchat",
  );

function readJson(file: string): Json | null {
  try {
    return JSON.parse(readFileSync(file, "utf8").replace(/^﻿/, ""));
  } catch {
    return null;
  }
}

interface Debate {
  id: string;
  parent: string;
  title: string;
  round: number;
  maxRounds: number;
  ended: boolean;
  room: Json;
}

function debates(): Debate[] {
  const dir = groupChatDir();
  const out: Debate[] = [];
  for (const name of existsSync(dir) ? readdirSync(dir) : []) {
    const m = /^debate-([a-z0-9]+)\.json$/.exec(name);
    if (!m) continue;
    const room = readJson(path.join(dir, name));
    const d = room?.debateRoom;
    if (!d || typeof d.parent !== "string") continue;
    out.push({
      id: m[1],
      parent: d.parent,
      title: String(d.title ?? ""),
      round: Number(room.debate?.round ?? 0),
      maxRounds: Number(d.maxRounds ?? 0),
      ended: Boolean(d.endedAt),
      room,
    });
  }
  return out.sort((a, b) => String(a.room.debateRoom.startedAt).localeCompare(String(b.room.debateRoom.startedAt)));
}

/** A debate seat's name and model, from its latest message or its turn in the running round. */
function seatLabel(room: Json, seat: string): { name: string; model: string } {
  const turn = room.round?.turns?.[seat];
  const last = [...(room.messages ?? [])].reverse().find((m: Json) => m.from === seat);
  const name = last?.name || (seat === "gpt" ? "GPT" : seat === "claude" ? "Claude" : capital(seat));
  return { name, model: turn?.label || last?.model || "" };
}

async function debateRow(paseo: PaseoApi, d: Debate): Promise<CoordinatorThread> {
  const members: CoordinatorMember[] = [];
  for (const [seat, st] of Object.entries((d.room.seats ?? {}) as Record<string, Json>)) {
    if (!st?.agentId) continue;
    const label = seatLabel(d.room, seat);
    const turn = d.room.round?.turns?.[seat];
    let state: MemberState = turn?.status === "writing" ? "working" : "done";
    if (!d.ended) {
      const found = await paseo.agents
        .ref(st.agentId)
        .refresh()
        .catch(() => null);
      if (found?.agent.pendingPermissions?.length) state = "needs-you";
    }
    members.push({ agentId: st.agentId, name: label.name, model: label.model, state, depth: 1 });
  }
  const status = d.ended
    ? `끝남 · ${d.round}라운드`
    : d.room.round?.summary
      ? "정리 중"
      : `${Math.max(d.round, 1)}라운드${d.maxRounds ? ` / 최대 ${d.maxRounds}` : ""}`;
  return {
    id: `D-${d.id}`,
    kind: "debate",
    title: d.title || "토론",
    agentId: null,
    debateId: d.id,
    state: d.ended ? "done" : "working",
    questions: [],
    status,
    members,
  };
}

// ---- the rows -------------------------------------------------------------------------------------

export async function coordinatorViewImpl(
  repoRootPath: string,
  paseo: PaseoApi,
): Promise<{ agentId: string | null; threads: CoordinatorThread[] }> {
  const folder = folderOf(path.resolve(repoRootPath));
  const current = coordinatorOf(folder);
  const agentId = current && (await isOpenable(paseo, current)) ? current : null;
  const st = shortTerm(folder);
  const rows = await Promise.all(
    (st?.threads ?? []).map(async (thread): Promise<CoordinatorThread> => {
      const questions = st?.waiting.get(thread.id) ?? [];
      let agent: Snapshot | null = null;
      try {
        agent = ((await paseo.agents.ref(thread.agentId).refresh())?.agent as unknown as Snapshot) ?? null;
      } catch {
        /* Paseo no longer knows the chat: it is not working, and there is nothing to open */
      }
      const known = Boolean(agent && !agent.archivedAt);
      const live = agent && known ? stateOf(agent) : "done";
      const members = known ? await membersOf(paseo, thread.agentId) : [];
      const asking = live === "needs-you" || members.some((m) => m.state === "needs-you");
      return {
        id: thread.id,
        kind: (KINDS.includes(thread.kind) ? thread.kind : "chat") as RowKind,
        title: thread.title,
        agentId: known ? thread.agentId : null,
        debateId: null,
        state: questions.length || asking ? "needs-you" : live === "working" || members.some((m) => m.state === "working") ? "working" : "done",
        questions: questions.length ? questions : asking ? ["답변을 기다리고 있어요. 눌러서 채팅에서 답해 주세요."] : [],
        status: thread.note,
        members,
      };
    }),
  );
  // Debates started by the coordinator or by one of its threads.
  const owners = new Set([current, ...(st?.threads ?? []).map((t) => t.agentId)].filter(Boolean));
  const mine = debates().filter((d) => owners.has(d.parent));
  rows.push(...(await Promise.all(mine.map((d) => debateRow(paseo, d)))));
  return { agentId, threads: rows };
}

// ---- reading one chat inside the screen -----------------------------------------------------------

const MAX_LINES = 120;
const clip = (t: string, n = 4000) => (t.length > n ? `${t.slice(0, n)}…` : t);

export async function readChatImpl(
  paseo: PaseoApi,
  input: { agentId: string | null; debateId: string | null },
): Promise<{ error: string | null; title: string; working: boolean; lines: ChatLine[] }> {
  if (input.debateId) {
    if (!/^[a-z0-9]+$/.test(input.debateId)) return { error: "No such debate.", title: "", working: false, lines: [] };
    const room = readJson(path.join(groupChatDir(), `debate-${input.debateId}.json`));
    if (!room) return { error: "The debate could not be read.", title: "", working: false, lines: [] };
    const lines: ChatLine[] = (room.messages ?? []).slice(-MAX_LINES).map((m: Json) => ({
      from: m.from === "andy" ? "andy" : "model",
      who: m.from === "andy" ? "주제" : String(m.model ?? "").startsWith(m.name) ? m.model : `${m.name}${m.model ? ` · ${m.model}` : ""}`,
      text: clip(String(m.text ?? "")),
    }));
    if (room.round) {
      const waiting = (room.round.order ?? []).filter((s: string) => room.round.turns?.[s]?.status === "writing");
      if (waiting.length) {
        lines.push({
          from: "note",
          who: "",
          text: `${waiting.map((s: string) => seatLabel(room, s).name).join(", ")} 작성 중…`,
        });
      }
    }
    return { error: null, title: String(room.debateRoom?.title ?? "토론"), working: !room.debateRoom?.endedAt, lines };
  }
  if (!input.agentId) return { error: "Nothing to open.", title: "", working: false, lines: [] };
  const ref = paseo.agents.ref(input.agentId);
  try {
    const page = await ref.timeline.refetch({ direction: "tail", limit: MAX_LINES });
    const agent = page.agent as unknown as Snapshot | null;
    const lines: ChatLine[] = [];
    for (const entry of page.entries) {
      const item = entry.item as Json;
      if (item.type === "user_message") lines.push({ from: "andy", who: "", text: clip(String(item.text ?? "")) });
      else if (item.type === "assistant_message") {
        const last = lines[lines.length - 1];
        // Streamed pieces of one reply arrive as several items.
        if (last?.from === "model") last.text = clip(last.text + String(item.text ?? ""));
        else lines.push({ from: "model", who: "", text: clip(String(item.text ?? "")) });
      } else if (item.type === "tool_call") lines.push({ from: "tool", who: "", text: String(item.name ?? "tool") });
      else if (item.type === "error") lines.push({ from: "note", who: "", text: clip(String(item.message ?? "error")) });
    }
    return {
      error: page.error ?? null,
      title: agent?.title ?? "Chat",
      working: agent ? stateOf(agent) === "working" : false,
      lines,
    };
  } catch (e) {
    return { error: `The chat could not be read: ${(e as Error).message}`, title: "", working: false, lines: [] };
  }
}

export async function sendChatImpl(
  paseo: PaseoApi,
  input: { agentId: string; text: string },
): Promise<{ ok: boolean; error: string | null }> {
  try {
    await paseo.agents.ref(input.agentId).send(input.text);
    return { ok: true, error: null };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}
