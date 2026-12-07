// RPC contracts, shared by the backend handlers and the Memory section. Schemas only: no Node here.

import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const ItemSchema = z.object({
  id: z.string(),
  /** Ongoing work: the run or judgement folder. A flag: the entry it is about ("D3", "Goal"). */
  ref: z.string(),
  text: z.string(),
  by: z.string(),
  date: z.string(),
});
export type MemoryItem = z.infer<typeof ItemSchema>;

const MemoryViewSchema = z.object({
  /** Documents\.arbiter-memory\<repo>\memory.md */
  file: z.string(),
  exists: z.boolean(),
  goal: z.object({ text: z.string(), by: z.string(), date: z.string() }),
  map: z.array(ItemSchema),
  access: z.array(ItemSchema),
  decisions: z.array(ItemSchema),
  /** Files the coordinator wrote for agents. `ref` is the file's name in the notes folder. */
  notes: z.array(ItemSchema),
  work: z.array(ItemSchema),
  flags: z.array(ItemSchema),
});
export type MemoryView = z.infer<typeof MemoryViewSchema>;

export const EDITABLE_SECTIONS = ["map", "access", "decisions"] as const;
export type EditableSection = (typeof EDITABLE_SECTIONS)[number];

/**
 * One edit Andy made in the Memory section. Ongoing work can only be removed ("W1"). Removing a note
 * ("N1") also deletes its file.
 */
const EditSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("goal"), text: z.string() }),
  z.object({ op: z.literal("add"), section: z.enum(EDITABLE_SECTIONS), text: z.string() }),
  z.object({ op: z.literal("set"), id: z.string(), text: z.string() }),
  z.object({ op: z.literal("remove"), id: z.string() }),
]);
export type MemoryEdit = z.infer<typeof EditSchema>;

const ResultSchema = z.object({ ok: z.boolean(), error: z.string().nullable() });

export const readMemory = defineRpc({
  name: "memory.read",
  input: z.object({ repoRoot: z.string().min(1) }),
  output: MemoryViewSchema,
});

/** Saved together under the memory's lock. Refused when a text looks like a key or password. */
export const saveMemory = defineRpc({
  name: "memory.save",
  input: z.object({ repoRoot: z.string().min(1), edits: z.array(EditSchema).min(1) }),
  output: ResultSchema,
});

/** A flagged unattended change: keep the new text, or put the old one back. */
export const resolveFlag = defineRpc({
  name: "memory.flag.resolve",
  input: z.object({
    repoRoot: z.string().min(1),
    id: z.string(),
    action: z.enum(["keep", "restore"]),
  }),
  output: ResultSchema,
});

/** The host's projects, for the Memory screen's project list. `root` is the repo the memory belongs to. */
export const listProjects = defineRpc({
  name: "memory.projects",
  input: z.object({}),
  output: z.object({
    projects: z.array(z.object({ id: z.string(), name: z.string(), root: z.string() })),
  }),
});

/** The text of one file in the notes folder, for the Notes card. */
export const readNote = defineRpc({
  name: "memory.note.read",
  input: z.object({ repoRoot: z.string().min(1), name: z.string().min(1) }),
  output: z.object({ ok: z.boolean(), error: z.string().nullable(), text: z.string() }),
});

export const THREAD_STATES = ["working", "needs-you", "done"] as const;
export type ThreadState = (typeof THREAD_STATES)[number];

export const ROW_KINDS = ["chat", "committee", "orchestration", "loop", "debate"] as const;
export type RowKind = (typeof ROW_KINDS)[number];

export const MEMBER_STATES = ["working", "needs-you", "done", "error"] as const;
export type MemberState = (typeof MEMBER_STATES)[number];

/** A chat under a row: a Committee or debate member, an Orchestration worker. */
const MemberSchema = z.object({
  agentId: z.string(),
  name: z.string(),
  /** "Opus 5.5"; empty when Paseo does not say. */
  model: z.string(),
  state: z.enum(MEMBER_STATES),
  /** 1 directly under the row, 2 under a member (a Loop's Orchestrator's workers). */
  depth: z.number().int(),
});
export type CoordinatorMember = z.infer<typeof MemberSchema>;

const ThreadSchema = z.object({
  /** "T1", or "D<id>" for a debate: the coordinator's own name for it. */
  id: z.string(),
  kind: z.enum(ROW_KINDS),
  title: z.string(),
  /** The thread's chat, or null when Paseo no longer knows it (and for a debate). */
  agentId: z.string().nullable(),
  /** A debate's id: its whole transcript opens from the row. */
  debateId: z.string().nullable(),
  state: z.enum(THREAD_STATES),
  /** What the thread is waiting on Andy for; empty unless the state is "needs-you". */
  questions: z.array(z.string()),
  /** Where it stands, in a few words ("2라운드", the coordinator's last note). */
  status: z.string(),
  members: z.array(MemberSchema),
});
export type CoordinatorThread = z.infer<typeof ThreadSchema>;

/** One repo's coordinator and the chats it started, for the Coordinator screen. */
export const coordinatorView = defineRpc({
  name: "coordinator.view",
  input: z.object({ repoRoot: z.string().min(1) }),
  output: z.object({
    /** The coordinator chat, or null when this repo has none. */
    agentId: z.string().nullable(),
    threads: z.array(ThreadSchema),
  }),
});

const ChatLineSchema = z.object({
  /** andy: what was sent to the chat; model: its reply; tool: a tool it ran; note: an error or notice. */
  from: z.enum(["andy", "model", "tool", "note"]),
  /** For a debate: who wrote it ("Claude · Opus 5.5"). */
  who: z.string(),
  text: z.string(),
});
export type ChatLine = z.infer<typeof ChatLineSchema>;

/** The latest of one chat, or a whole debate, to read inside the Coordinator screen. */
export const readChat = defineRpc({
  name: "coordinator.chat.read",
  input: z.object({ agentId: z.string().nullable(), debateId: z.string().nullable() }),
  output: z.object({
    error: z.string().nullable(),
    title: z.string(),
    /** working while the chat or debate is writing. */
    working: z.boolean(),
    lines: z.array(ChatLineSchema),
  }),
});

/** A message from Andy to one chat, from inside the Coordinator screen. */
export const sendChat = defineRpc({
  name: "coordinator.chat.send",
  input: z.object({ agentId: z.string().min(1), text: z.string().min(1) }),
  output: z.object({ ok: z.boolean(), error: z.string().nullable() }),
});

/** The repo's coordinator chat. Starts one, with the Coordinator card's model, when there is none. */
export const openCoordinator = defineRpc({
  name: "coordinator.open",
  input: z.object({ repoRoot: z.string().min(1) }),
  output: z.object({
    ok: z.boolean(),
    error: z.string().nullable(),
    agentId: z.string().nullable(),
  }),
});
