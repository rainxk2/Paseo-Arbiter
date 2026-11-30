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
  work: z.array(ItemSchema),
  flags: z.array(ItemSchema),
});
export type MemoryView = z.infer<typeof MemoryViewSchema>;

export const EDITABLE_SECTIONS = ["map", "access", "decisions"] as const;
export type EditableSection = (typeof EDITABLE_SECTIONS)[number];

/** One edit Andy made in the Memory section. Ongoing work is never edited here. */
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
