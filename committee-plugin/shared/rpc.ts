// RPC contracts, shared by the backend handlers and the client surface.
//
// Nothing here touches Node: this file is imported from both sides, so it holds schemas only.

import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const CONFIG_NAMES = ["seats", "roles", "loop"] as const;
export type ConfigName = (typeof CONFIG_NAMES)[number];

const ConfigNameSchema = z.enum(CONFIG_NAMES);

/** The three config files under ~/.committee, read as text so the editor round-trips comments. */
export const readConfigs = defineRpc({
  name: "committee.configs.read",
  input: z.object({}),
  output: z.object({
    home: z.string(),
    files: z.array(
      z.object({
        name: ConfigNameSchema,
        path: z.string(),
        exists: z.boolean(),
        text: z.string(),
        summary: z.string(),
      }),
    ),
  }),
});

export const writeConfig = defineRpc({
  name: "committee.configs.write",
  input: z.object({ name: ConfigNameSchema, text: z.string() }),
  // Refused rather than written when the text is not valid JSON: a broken config file fails every
  // future round at spawn time, far from the edit that caused it.
  output: z.object({ ok: z.boolean(), error: z.string().nullable(), summary: z.string() }),
});

// ---------------------------------------------------------------- settings

/**
 * What Paseo will actually accept, asked of Paseo rather than hardcoded.
 *
 * A mode id belongs to one provider: `acceptEdits` is Claude's and `auto-review` is Codex's. Pairing
 * a provider with the other's mode has already broken a live run — the independent cross-review
 * swapped provider without swapping mode — so the picker has to know which options belong together
 * instead of offering one flat list.
 */
const SelectOption = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().optional(),
});

export const readProviderOptions = defineRpc({
  name: "committee.providers.options",
  input: z.object({}),
  output: z.object({
    providers: z.array(
      z.object({
        id: z.string(),
        label: z.string(),
        status: z.string(),
        error: z.string().nullable(),
        modes: z.array(SelectOption),
        defaultModeId: z.string().nullable(),
        models: z.array(
          SelectOption.extend({
            thinking: z.array(SelectOption),
            defaultThinkingId: z.string().nullable(),
            isDefault: z.boolean().optional(),
          }),
        ),
      }),
    ),
  }),
});

export const FAST_CAPABILITY_STATUSES = ["supported", "unsupported", "unknown"] as const;
export type FastCapabilityStatus = (typeof FAST_CAPABILITY_STATUSES)[number];

const ProviderModelPairSchema = z.object({ provider: z.string(), model: z.string() });
const FastCapabilitySchema = z.object({
  provider: z.string(),
  model: z.string(),
  status: z.enum(FAST_CAPABILITY_STATUSES),
  reason: z.string(),
});

/** Probes the exact provider/model pairs that the settings cards currently show. */
export const readProviderCapabilities = defineRpc({
  name: "committee.providers.capabilities",
  input: z.object({ pairs: z.array(ProviderModelPairSchema) }),
  output: z.object({ capabilities: z.array(FastCapabilitySchema) }),
});

export const SLOT_KEYS = [
  "c1",
  "c2",
  "arbiter",
  "finder",
  "implementer",
  "reviewer",
  "reviewer.independent",
  "orchestrator",
] as const;
export type SlotKey = (typeof SLOT_KEYS)[number];

const SlotSchema = z.object({
  key: z.enum(SLOT_KEYS),
  group: z.enum(["committee", "orchestration"]),
  label: z.string(),
  note: z.string(),
  file: ConfigNameSchema,
  provider: z.string(),
  model: z.string(),
  thinking: z.string(),
  mode: z.string(),
  fast: z.boolean(),
});

export const WORKFLOW_KEYS = ["committee", "orchestration", "loop"] as const;
export type WorkflowKey = (typeof WORKFLOW_KEYS)[number];
const WorkflowSkillsSchema = z.object({
  grillMe: z.boolean(),
  ponytail: z.boolean(),
  iHaveAdhd: z.boolean(),
});

/**
 * The committee's round cap: a top-level `maxRounds` in seats.json beside the seats, an integer from
 * 3 to 10, absent meaning 3. The seat runner refuses a round above it by name and freezes it per
 * judgement at the first round; the loop driver's default judgement deadline is 55 minutes per
 * round of it. The range is the transport's `assertMaxRounds` range, repeated here because a plugin
 * cannot import the machinery's library.
 */
export const MIN_ROUNDS = 3;
export const MAX_ROUNDS = 10;
export const DEFAULT_MAX_ROUNDS = 3;
/** Handoffs between the two Orchestration reviewers in one attempt (`reviewer.handoffs`). */
export const MIN_HANDOFFS = 1;
export const MAX_HANDOFFS = 10;
export const DEFAULT_HANDOFFS = 5;

/** Every configurable agent, grouped by what it does rather than by which file holds it, plus the cap. */
export const readSettings = defineRpc({
  name: "committee.settings.read",
  input: z.object({}),
  output: z.object({
    home: z.string(),
    slots: z.array(SlotSchema),
    maxRounds: z.number().int(),
    crossReview: z.boolean(),
    handoffs: z.number().int(),
    workflowSkills: z.object({
      committee: WorkflowSkillsSchema,
      orchestration: WorkflowSkillsSchema,
      loop: WorkflowSkillsSchema,
    }),
    error: z.string().nullable(),
  }),
});

export const writeWorkflowSkills = defineRpc({
  name: "committee.settings.write-workflow-skills",
  input: z.object({
    workflow: z.enum(WORKFLOW_KEYS),
    grillMe: z.boolean(),
    ponytail: z.boolean(),
    iHaveAdhd: z.boolean(),
  }),
  output: z.object({ ok: z.boolean(), error: z.string().nullable() }),
});

export const writeMaxRounds = defineRpc({
  // Paseo validates RPC names against /^[a-z][a-z0-9._-]*$/ at load: a capital letter here made
  // the whole plugin fail to load and took the Committee sidebar down until it was renamed.
  name: "committee.settings.write-max-rounds",
  input: z.object({ maxRounds: z.number().int().min(MIN_ROUNDS).max(MAX_ROUNDS) }),
  output: z.object({ ok: z.boolean(), error: z.string().nullable() }),
});

/** `reviewer.independentEnabled` in roles.json; only an explicit false skips the cross-review. */
export const writeCrossReview = defineRpc({
  name: "committee.settings.write-cross-review",
  input: z.object({ enabled: z.boolean() }),
  output: z.object({ ok: z.boolean(), error: z.string().nullable() }),
});

/** `reviewer.handoffs` in roles.json; review-task.mjs freezes it per attempt. */
export const writeHandoffs = defineRpc({
  name: "committee.settings.write-handoffs",
  input: z.object({ handoffs: z.number().int().min(MIN_HANDOFFS).max(MAX_HANDOFFS) }),
  output: z.object({ ok: z.boolean(), error: z.string().nullable() }),
});

export const writeSettings = defineRpc({
  name: "committee.settings.write",
  input: z.object({
    key: z.enum(SLOT_KEYS),
    provider: z.string().min(1),
    model: z.string(),
    thinking: z.string(),
    mode: z.string(),
    fast: z.boolean(),
  }),
  output: z.object({ ok: z.boolean(), error: z.string().nullable() }),
});

const JudgementSchema = z.object({
  id: z.string(),
  dir: z.string(),
  outcome: z.string(),
  status: z.string(),
  rounds: z.number(),
  modifiedAt: z.string(),
});

const RunSchema = z.object({
  id: z.string(),
  dir: z.string(),
  outcome: z.string(),
  tasks: z.number(),
  modifiedAt: z.string(),
});

export const listChains = defineRpc({
  name: "committee.chains.list",
  input: z.object({}),
  output: z.object({
    projects: z.array(
      z.object({
        name: z.string(),
        judgements: z.array(JudgementSchema),
        runs: z.array(RunSchema),
        lastActivity: z.string(),
      }),
    ),
  }),
});

/** Reads one artifact — a verdict, an outcome, a piece of evidence, a chain log. */
export const readArtifact = defineRpc({
  name: "committee.artifact.read",
  input: z.object({ path: z.string() }),
  output: z.object({ path: z.string(), text: z.string(), truncated: z.boolean() }),
});

/**
 * Deletes one judgement, one run, or a whole project directory.
 *
 * Irreversible, and the thing being deleted is a record of work — so the backend re-derives what the
 * path is rather than trusting the caller: only a `judgement-NNN` / `run-NNN` directory or a project
 * directory under the two roots is accepted, never a root itself.
 */
export const deleteChain = defineRpc({
  name: "committee.chain.delete",
  input: z.object({ dir: z.string() }),
  output: z.object({ ok: z.boolean(), error: z.string().nullable(), removed: z.number() }),
});

export const listArtifacts = defineRpc({
  name: "committee.artifact.list",
  input: z.object({ dir: z.string() }),
  output: z.object({
    dir: z.string(),
    entries: z.array(z.object({ name: z.string(), path: z.string(), size: z.number() })),
  }),
});

/**
 * Lists the folders inside one directory, so a repository can be picked instead of typed.
 *
 * Names only — never file contents. This browses the daemon machine, which is the machine a chain
 * would run on, and that is the point: a path typed on a phone still has to exist over there.
 */
export const listDirectories = defineRpc({
  name: "committee.dirs.list",
  input: z.object({ path: z.string().optional() }),
  output: z.object({
    path: z.string(),
    parent: z.string().nullable(),
    isRepo: z.boolean(),
    error: z.string().nullable(),
    entries: z.array(z.object({ name: z.string(), path: z.string(), isRepo: z.boolean() })),
  }),
});

export const startLoop = defineRpc({
  name: "committee.loop.start",
  input: z.object({
    problem: z.string().min(20),
    repo: z.string().min(1),
    project: z.string().min(1),
    maxJudgements: z.number().int().min(1).max(5).default(2),
  }),
  output: z.object({
    ok: z.boolean(),
    error: z.string().nullable(),
    project: z.string(),
    problemPath: z.string(),
    // Where the detached runner's stdout and stderr go. A chain that dies on startup says why here
    // and nowhere else.
    logPath: z.string(),
    pid: z.number().nullable(),
    preflight: z.boolean(),
    agentId: z.string().nullable(),
  }),
});

export const CONTRACTS = {
  readConfigs,
  writeConfig,
  listChains,
  readArtifact,
  listArtifacts,
  startLoop,
};
