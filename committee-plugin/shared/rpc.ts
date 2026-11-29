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
  /** Who is signed in where this model runs: "name@x.com (Max 5x)", "API key" or "not signed in". */
  account: z.string(),
});
export type ModelEntry = z.infer<typeof ModelEntrySchema>;

// A role holds the short name of a model from the models list ("opus", "astra").
const SettingsViewSchema = z.object({
  file: z.string(),
  exists: z.boolean(),
  error: z.string().nullable(),
  problems: z.array(z.string()),
  models: z.array(ModelEntrySchema),
  committee: z.object({
    c1: z.string(),
    c2: z.string(),
    checkerClaude: z.string(),
    checkerCodex: z.string(),
    auditorClaude: z.string(),
    auditorCodex: z.string(),
    tester: z.string(),
    writer: z.string(),
    humanizerSkill: z.string(),
    browserProfileC1: z.string(),
    browserProfileC2: z.string(),
    maxRounds: z.number().int(),
    assumeGrowth: z.boolean(),
  }),
  orchestration: z.object({
    present: z.boolean(),
    implementer: z.string(),
    reviewerA: z.string(),
    reviewerB: z.string(),
    merger: z.string(),
    planCheckerClaude: z.string(),
    planCheckerCodex: z.string(),
    crossReview: z.boolean(),
    handoffCap: z.number().int(),
    parallel: z.number().int(),
    baseBranch: z.string(),
    mergeMethod: z.string(),
    prLanguage: z.string(),
    humanizer: z.string(),
  }),
  loop: z.object({
    present: z.boolean(),
    lead: z.string(),
    maxJudgements: z.number().int(),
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
  /** A dotted place in the config, e.g. "orchestration.handoffCap" or "models.opus". */
  path: z.string().min(1),
  /** The new value. For "models.<name>": a model entry, or null to remove it. */
  value: z.unknown(),
});
export type Change = z.infer<typeof ChangeSchema>;

/**
 * Changes saved together into config.json. Refused when they would leave a config the runners
 * reject (a reviewer from the wrong family, a model nobody defined), with the reason. Several
 * changes go in one save when no single one of them is valid alone, such as swapping the families
 * of the Implementer and both Reviewers.
 */
export const writeSettings = defineRpc({
  // Paseo validates RPC names against /^[a-z][a-z0-9._-]*$/ at load.
  name: "committee.settings.change",
  input: z.object({ changes: z.array(ChangeSchema).min(1) }),
  output: z.object({ ok: z.boolean(), error: z.string().nullable() }),
});
