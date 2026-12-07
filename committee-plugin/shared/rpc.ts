// RPC contracts, shared by the backend handlers and the client surface.
//
// Nothing here touches Node: this file is imported from both sides, so it holds schemas only.

import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

// gemini runs on the Antigravity CLI (`agy`), Google's successor to the Gemini CLI.
export const FAMILIES = ["claude", "codex", "gemini"];
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
export const MERGE_METHODS = ["squash", "merge", "rebase"];
export const PR_LANGUAGES = ["english", "korean"];

const ModelEntrySchema = z.object({
  key: z.string(),
  family: z.string(),
  model: z.string(),
  effort: z.string(),
  /** The reasoning levels the model takes, when it takes fewer than all five (Gemini models). */
  efforts: z.array(z.string()).optional(),
  fast: z.boolean(),
  auth: z.enum(["subscription", "api"]),
  home: z.string(),
  /** The account this model runs on, as the account picker shows it: "Claude Max 5x (name@x.com)",
   * "ChatGPT Business Prolite (name@x.com)", "Codex API" or "Claude (not signed in)". */
  account: z.string(),
  /** Groups models that run on the same sign-in: family, auth and the folder the sign-in lives in. */
  accountId: z.string(),
  /** Relative price from the config (higher is more expensive); 0 when unset. Pickers sort by it. */
  cost: z.number(),
});
export type ModelEntry = z.infer<typeof ModelEntrySchema>;

// A role holds the short name of a model from the models list ("opus", "astra").
const SettingsViewSchema = z.object({
  file: z.string(),
  exists: z.boolean(),
  error: z.string().nullable(),
  problems: z.array(z.string()),
  models: z.array(ModelEntrySchema),
  /** Each role's model and its own reasoning, Fast and permission, by config path ("seats.c1", "orchestration.merger", "coordinator.thread"). */
  roles: z.record(
    z.string(),
    z.object({ key: z.string(), effort: z.string(), fast: z.boolean(), permission: z.string().optional() }),
  ),
  committee: z.object({
    c1: z.string(),
    c2: z.string(),
    checker: z.string(),
    auditor: z.string(),
    tester: z.string(),
    writer: z.string(),
    /** The Watcher's model, or "" for none. */
    watcher: z.string(),
    humanizerSkill: z.string(),
    browserProfileC1: z.string(),
    browserProfileC2: z.string(),
    maxRounds: z.number().int(),
    assumeGrowth: z.boolean(),
    /** The Research mode switch: on, /committee runs research mode; off, a decision. */
    researchMode: z.boolean(),
    reportLanguage: z.string(),
  }),
  orchestration: z.object({
    present: z.boolean(),
    orchestrator: z.string(),
    implementer: z.string(),
    reviewerA: z.string(),
    reviewerB: z.string(),
    merger: z.string(),
    /** The Watcher's model, or "" for none. */
    watcher: z.string(),
    crossReview: z.boolean(),
    handoffCap: z.number().int(),
    parallel: z.number().int(),
    baseBranch: z.string(),
    mergeMethod: z.string(),
    prLanguage: z.string(),
    humanizer: z.string(),
  }),
  /** The Coordinator tab: each role's model, or "" while none is picked. */
  coordinator: z.object({
    coordinator: z.string(),
    thread: z.string(),
    arbiter: z.string(),
    /** The Watcher's model, or "" for none. */
    watcher: z.string(),
    /** The Subagent card's model, or "" to use the Thread card's. */
    subagent: z.string(),
    subagentOn: z.boolean(),
  }),
  /** The Group Chat tab: each seat's model ("" while empty) and its bubble colour ("" for the default). */
  groupChat: z.object({
    claude: z.string(),
    gpt: z.string(),
    third: z.string(),
    colors: z.object({ claude: z.string(), gpt: z.string(), third: z.string(), andy: z.string() }),
  }),
});
export type SettingsView = z.infer<typeof SettingsViewSchema>;

/** The whole of ~/.committee/config.json, as the screen shows it. */
export const readSettings = defineRpc({
  name: "committee.settings.read",
  input: z.object({}),
  output: SettingsViewSchema,
});

const ChangeSchema = z.object({
  /** A dotted place in the config, e.g. "orchestration.handoffCap". */
  path: z.string().min(1),
  /** The new value. */
  value: z.unknown(),
});
export type Change = z.infer<typeof ChangeSchema>;

/**
 * Changes saved together into config.json. Refused when they would leave a config the runners
 * reject (a model nobody defined, a bad number), with the reason. Picking any model for any role is
 * always allowed.
 */
export const writeSettings = defineRpc({
  // Paseo validates RPC names against /^[a-z][a-z0-9._-]*$/ at load.
  name: "committee.settings.change",
  input: z.object({ changes: z.array(ChangeSchema).min(1) }),
  output: z.object({ ok: z.boolean(), error: z.string().nullable() }),
});

// ---- Group Chat ---------------------------------------------------------------------------------

/** The three seats: one Claude model, one GPT model, and one model from a third company. */
export const SEATS = ["claude", "gpt", "third"] as const;
export type Seat = (typeof SEATS)[number];

/** The bubble colours a seat card offers. "" is the theme's own colour. */
export const BUBBLE_COLORS = [
  "#D97757",
  "#10A37F",
  "#4285F4",
  "#8E44AD",
  "#E0A800",
  "#E74C3C",
  "#16A085",
  "#7F8C8D",
];

const ChatMessageSchema = z.object({
  id: z.string(),
  /** "andy", or the seat that wrote it. */
  from: z.enum(["andy", ...SEATS]),
  /** "Claude", "GPT"; empty for Andy. */
  name: z.string(),
  /** The model that wrote it, as "Opus 5.5"; empty for Andy. */
  model: z.string(),
  text: z.string(),
  at: z.string(),
  /** Written in a debate round. */
  debate: z.boolean(),
});
export type ChatMessage = z.infer<typeof ChatMessageSchema>;

const SeatViewSchema = z.object({
  seat: z.enum(SEATS),
  name: z.string(),
  /** What Andy types after @ to call this seat alone. */
  handle: z.string(),
  model: z.string(),
  color: z.string(),
});

const GroupChatViewSchema = z.object({
  /** The seats with a model on their card. An empty seat is not in the room. */
  seats: z.array(SeatViewSchema),
  messages: z.array(ChatMessageSchema),
  /** The wait list of the round now running, or null when nobody is answering. */
  round: z
    .object({
      debate: z.boolean(),
      waiting: z.array(z.object({ seat: z.enum(SEATS), status: z.enum(["writing", "done"]) })),
    })
    .nullable(),
  debate: z.boolean(),
  /** The colour of Andy's own bubbles, or "" for the theme's accent. */
  andyColor: z.string(),
  error: z.string().nullable(),
});
export type GroupChatView = z.infer<typeof GroupChatViewSchema>;

/** One workspace's room. Each workspace folder has its own; the models work in that folder. */
export const groupChatView = defineRpc({
  name: "groupchat.view",
  input: z.object({ folder: z.string().min(1) }),
  output: GroupChatViewSchema,
});

const ResultSchema = z.object({ ok: z.boolean(), error: z.string().nullable() });

/** Andy's message. No @: every seat in the room answers. @claude / @gpt: only those answer. */
export const groupChatSend = defineRpc({
  name: "groupchat.send",
  input: z.object({ folder: z.string().min(1), text: z.string().min(1) }),
  output: ResultSchema,
});

/** Starts or stops a debate. A debate runs round after round until Andy stops it. */
/** Stops the answers being written now, as the stop button of a Paseo chat does. Ends a debate too. */
export const groupChatStop = defineRpc({
  name: "groupchat.stop",
  input: z.object({ folder: z.string().min(1) }),
  output: ResultSchema,
});

export const groupChatDebate = defineRpc({
  name: "groupchat.debate",
  input: z.object({ folder: z.string().min(1), on: z.boolean(), text: z.string() }),
  output: ResultSchema,
});

/**
 * /debate in a coordinator chat or one of its threads: that chat is told Andy asked for a debate,
 * and starts it with its start_debate tool.
 */
export const debateRequest = defineRpc({
  name: "groupchat.debate.request",
  input: z.object({ agentId: z.string().min(1), topic: z.string() }),
  output: ResultSchema,
});
