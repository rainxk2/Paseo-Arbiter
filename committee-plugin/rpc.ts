// RPC contracts, shared by the backend handlers and the client surface.
//
// Nothing here touches Node: this file is imported from both sides, so it holds schemas only.

import { defineRpc } from "@getpaseo/plugin/server";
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
const SelectOption = z.object({ id: z.string(), label: z.string(), description: z.string().optional() });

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
  // Empty for a slot every launcher honours. Non-empty names the launcher that does not, because a
  // card that saves cleanly and then changes nothing has to say so where it is edited. This field
  // is not decoration: SlotSchema is a z.object, which strips unknown keys, so without it the
  // server's value would vanish on the wire and the badge would silently never render.
  //
  // Defaulted rather than required, because the two sides can be different ages. A client newer
  // than the daemon's installed server receives slots with no `scope` at all; required, that fails
  // SlotSchema and the whole settings panel renders nothing. The cost of a skew has to be the badge,
  // not the surface it explains.
  scope: z.string().default(""),
  file: ConfigNameSchema,
  provider: z.string(),
  model: z.string(),
  thinking: z.string(),
  mode: z.string(),
  fast: z.boolean(),
});

/** Every configurable agent, grouped by what it does rather than by which file holds it. */
export const readSettings = defineRpc({
  name: "committee.settings.read",
  input: z.object({}),
  output: z.object({ home: z.string(), slots: z.array(SlotSchema), error: z.string().nullable() }),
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
    // The chain's one input document, whichever entrance it is. `kind` says which: a problem is
    // judged by a committee first, a plan is implemented directly and defers the committee until an
    // escalation. They are one field because the driver accepts exactly one of `--problem` and
    // `--from-plan` and refuses both together.
    problem: z.string().min(20),
    // Defaulted, so a client older than this server keeps starting problem chains rather than
    // failing to parse.
    kind: z.enum(["problem", "plan"]).default("problem"),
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
  }),
});

export const CONTRACTS = { readConfigs, writeConfig, listChains, readArtifact, listArtifacts, startLoop };
