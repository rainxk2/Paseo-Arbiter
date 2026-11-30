// RPC contracts, shared by the backend handlers and the client surface.
//
// Nothing here touches Node: this file is imported from both sides, so it holds schemas only.

import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const FAMILIES = ["claude", "codex"];
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
export const MERGE_METHODS = ["squash", "merge", "rebase"];
export const PR_LANGUAGES = ["english", "korean"];

const ModelEntrySchema = z.object({
  key: z.string(),
  family: z.string(),
  model: z.string(),
  effort: z.string(),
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
