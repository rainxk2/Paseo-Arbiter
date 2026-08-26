// The in-runtime half of the fast-mode bridge.
//
// This file is intentionally dependency-light. It is loaded by Paseo.exe's Electron/Node
// entrypoint, not by the ordinary committee process, and imports the installed CLI internals only
// after the runtime has been selected.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { FAST_LAUNCH_ERROR } from "./fast-launch-protocol.mjs";

export const FAST_FEATURE_ID = "fast_mode";
export { FAST_LAUNCH_ERROR };
// Keep the old export name for callers that imported the marker before it was shared.
export const FAST_LAUNCH_ERROR_PREFIX = FAST_LAUNCH_ERROR;

export class FastLaunchEntryError extends Error {
  constructor(reason, message, options = {}) {
    super(message, options);
    this.name = "FastLaunchEntryError";
    this.reason = reason;
  }
}

function errorMessage(error) {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object") {
    if (typeof error.message === "string") return error.message;
    if (typeof error.error === "string") return error.error;
  }
  return String(error);
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function clean(value) {
  return typeof value === "string" ? value.trim() : value;
}

function asProviderModel(provider, model) {
  const providerText = clean(provider);
  const modelText = clean(model);
  if (typeof providerText !== "string") return { provider: providerText, model: modelText };
  const slash = providerText.indexOf("/");
  if (slash < 0 || modelText) return { provider: providerText, model: modelText };
  return {
    provider: providerText.slice(0, slash).trim(),
    model: providerText.slice(slash + 1).trim(),
  };
}

function capabilityPayload(response) {
  if (response && typeof response === "object" && response.payload && typeof response.payload === "object") {
    return response.payload;
  }
  return response;
}

function textLooksLikeModelFailure(text) {
  const normalized = String(text).trim();
  return /^(?:unknown|invalid)\s+model\b/i.test(normalized) ||
    /^model\b.*\b(?:not found|does not exist|is invalid|does not support fast(?: mode)?)\b/i.test(normalized);
}

function textLooksLikeProviderFailure(text) {
  const normalized = String(text).trim();
  return /^(?:unknown\s+provider\b|no client registered for provider\b|provider\b.*\b(?:is not available|is unavailable|is disabled|not found)\b)/i.test(normalized);
}

/**
 * Decide whether a real listProviderFeatures payload permits fast mode.
 *
 * A successful feature list without `fast_mode` proves that this provider/model pair cannot be
 * launched with Fast, but one response cannot tell whether the provider has no Fast feature at all
 * or this particular model lacks it. Keep that refusal neutral rather than claiming a model-level
 * cause. Explicit provider errors remain separate, while malformed or otherwise unanswerable data
 * stays unknown.
 */
export function decideFastCapability(response, providerOrOptions, modelArgument) {
  const options = providerOrOptions && typeof providerOrOptions === "object"
    ? providerOrOptions
    : { provider: providerOrOptions, model: modelArgument };
  const providerModel = asProviderModel(options.provider, options.model);
  const payload = capabilityPayload(response);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return {
      ok: false,
      status: "unknown",
      reason: "fast_mode_capability_unanswerable",
      detail: "listProviderFeatures returned no object",
    };
  }

  const error = typeof payload.error === "string" ? payload.error.trim() : "";
  if (error) {
    const reason = textLooksLikeModelFailure(error)
      ? "fast_mode_unsupported_model"
      : textLooksLikeProviderFailure(error)
        ? "fast_mode_unsupported_provider"
        : "fast_mode_capability_unanswerable";
    return {
      ok: false,
      status: reason === "fast_mode_capability_unanswerable" ? "unknown" : "unsupported",
      reason,
      detail: error,
      provider: providerModel.provider,
      model: providerModel.model,
    };
  }

  if (!Array.isArray(payload.features)) {
    return {
      ok: false,
      status: "unknown",
      reason: "fast_mode_capability_unanswerable",
      detail: "listProviderFeatures returned no features array",
      provider: providerModel.provider,
      model: providerModel.model,
    };
  }

  const fast = payload.features.find((feature) => feature && feature.id === FAST_FEATURE_ID);
  if (fast) {
    return {
      ok: true,
      status: "supported",
      reason: null,
      provider: providerModel.provider,
      model: providerModel.model,
      feature: fast,
    };
  }

  return {
    ok: false,
    status: "unsupported",
    reason: "fast_mode_unsupported",
    detail: `Fast mode is unavailable for ${providerModel.provider || "<missing>"}/${providerModel.model || "<missing>"}; capability response contained no ${FAST_FEATURE_ID} feature`,
    provider: providerModel.provider,
    model: providerModel.model,
  };
}

/**
 * Probe the exact provider/model through the already-open daemon connection.
 */
export async function probeFastCapability(client, options) {
  if (!client || typeof client.listProviderFeatures !== "function") {
    throw new FastLaunchEntryError(
      "fast_bridge_client_api_missing",
      "The bundled daemon client does not expose listProviderFeatures",
    );
  }
  const providerModel = asProviderModel(options?.provider, options?.model);
  if (!nonEmptyString(providerModel.provider) || !nonEmptyString(providerModel.model)) {
    throw new FastLaunchEntryError(
      "fast_mode_capability_unanswerable",
      "Fast capability requires an exact provider and model",
    );
  }

  let response;
  try {
    response = await client.listProviderFeatures({
      provider: providerModel.provider,
      model: providerModel.model,
      cwd: options.cwd,
      ...(options.modeId !== undefined ? { modeId: options.modeId } : {}),
      ...(options.thinkingOptionId !== undefined ? { thinkingOptionId: options.thinkingOptionId } : {}),
    });
  } catch (error) {
    throw new FastLaunchEntryError(
      "fast_mode_capability_unanswerable",
      `Could not answer fast capability for ${providerModel.provider}/${providerModel.model}: ${errorMessage(error)}`,
      { cause: error },
    );
  }

  const decision = decideFastCapability(response, providerModel);
  if (!decision.ok) {
    throw new FastLaunchEntryError(
      decision.reason,
      decision.detail || `Fast mode is unavailable for ${providerModel.provider}/${providerModel.model}`,
    );
  }
  return decision;
}

export function resolveNewWorkspaceKind(options = {}) {
  return options.newWorkspace ?? (options.worktree ? "worktree" : undefined);
}

/**
 * Keep the run workspace source construction byte-for-byte equivalent to the installed CLI's
 * branch inputs while delegating the actual source format to its exported helper.
 */
export function buildRunWorkspaceSource(options, cwd, buildWorkspaceSource) {
  if (typeof buildWorkspaceSource !== "function") {
    throw new FastLaunchEntryError(
      "fast_bridge_workspace_builder_missing",
      "The bundled CLI does not expose buildWorkspaceSource",
    );
  }
  const newWorkspace = resolveNewWorkspaceKind(options) ?? "local";
  try {
    return buildWorkspaceSource({
      isolation: newWorkspace,
      path: cwd,
      mode: options.worktreeMode,
      worktreeSlug: options.worktreeSlug ?? options.worktree,
      newBranch: options.newBranch,
      base: options.base,
      branch: options.branch,
      prNumber: options.prNumber,
      forge: options.forge,
    });
  } catch (error) {
    throw new FastLaunchEntryError(
      "fast_workspace_incompatible",
      `Fast workspace options are incompatible with the installed CLI: ${errorMessage(error)}`,
      { cause: error },
    );
  }
}

function requireWorkspace(value, cwd, reason, callerAgentId) {
  if (!value || typeof value !== "object" || !nonEmptyString(value.cwd)) {
    throw new FastLaunchEntryError(reason, "The installed CLI returned an unusable run workspace");
  }
  return {
    ...(value.id !== undefined ? { id: value.id } : {}),
    cwd: value.cwd || cwd,
    ...(value.callerAgentId || callerAgentId
      ? { callerAgentId: value.callerAgentId || callerAgentId }
      : {}),
    ...(value.created === true ? { created: true } : {}),
  };
}

/**
 * Reimplementation of the installed CLI's un-exported resolveRunWorkspace branch selection.
 *
 * The helper arguments are injectable so tests can prove all three ownership branches without
 * importing the app.asar. Production always supplies the two pinned exports from that bundle.
 */
export async function resolveRunWorkspace(
  client,
  options = {},
  cwd,
  { env = process.env, callerAgentId: callerAgentIdOverride, resolveExistingRunWorkspace, buildWorkspaceSource } = {},
) {
  if (!client || typeof client !== "object") {
    throw new FastLaunchEntryError("fast_bridge_client_api_missing", "The daemon client is unavailable");
  }
  if (!nonEmptyString(cwd)) {
    throw new FastLaunchEntryError("fast_workspace_incompatible", "Fast launch requires a working directory");
  }
  if (typeof resolveExistingRunWorkspace !== "function") {
    throw new FastLaunchEntryError(
      "fast_bridge_workspace_resolver_missing",
      "The bundled CLI does not expose resolveExistingRunWorkspace",
    );
  }
  if (typeof buildWorkspaceSource !== "function") {
    throw new FastLaunchEntryError(
      "fast_bridge_workspace_builder_missing",
      "The bundled CLI does not expose buildWorkspaceSource",
    );
  }

  const callerAgentId = clean(callerAgentIdOverride ?? options.callerAgentId ?? env?.PASEO_AGENT_ID);
  const callerScopedAgentId = clean(env?.PASEO_AGENT_ID);
  const newWorkspace = resolveNewWorkspaceKind(options);
  const explicit = newWorkspace ? undefined : clean(options.workspace);
  if (explicit) {
    try {
      return requireWorkspace(
        await resolveExistingRunWorkspace(client, explicit),
        cwd,
        "fast_workspace_incompatible",
        callerAgentId,
      );
    } catch (error) {
      if (error instanceof FastLaunchEntryError) throw error;
      throw new FastLaunchEntryError(
        "fast_workspace_incompatible",
        `Could not resolve workspace ${explicit}: ${errorMessage(error)}`,
        { cause: error },
      );
    }
  }

  if (!newWorkspace && callerScopedAgentId) {
    return { cwd, callerAgentId: callerAgentId || callerScopedAgentId };
  }

  const ambientWorkspaceId = newWorkspace ? undefined : clean(env?.PASEO_WORKSPACE_ID);
  if (ambientWorkspaceId) {
    try {
      return requireWorkspace(
        await resolveExistingRunWorkspace(client, ambientWorkspaceId),
        cwd,
        "fast_workspace_incompatible",
        callerAgentId,
      );
    } catch (error) {
      if (error instanceof FastLaunchEntryError) throw error;
      throw new FastLaunchEntryError(
        "fast_workspace_incompatible",
        `Could not resolve workspace ${ambientWorkspaceId}: ${errorMessage(error)}`,
        { cause: error },
      );
    }
  }

  if (typeof client.createWorkspace !== "function") {
    throw new FastLaunchEntryError(
      "fast_bridge_client_api_missing",
      "The bundled daemon client does not expose createWorkspace",
    );
  }
  const source = buildRunWorkspaceSource(options, cwd, buildWorkspaceSource);
  let result;
  try {
    result = await client.createWorkspace({ source });
  } catch (error) {
    throw new FastLaunchEntryError(
      "fast_workspace_create_failed",
      `Could not create a workspace for fast launch: ${errorMessage(error)}`,
      { cause: error },
    );
  }
  if (!result || !result.workspace) {
    throw new FastLaunchEntryError(
      "fast_workspace_create_failed",
      result?.error || "The daemon did not create a workspace for fast launch",
    );
  }
  return requireWorkspace(
    {
      id: result.workspace.id,
      cwd: result.workspace.workspaceDirectory ?? cwd,
      created: true,
    },
    cwd,
    "fast_workspace_create_failed",
    callerAgentId,
  );
}

export const resolveFastRunWorkspace = resolveRunWorkspace;

function bundledPaths(runtime) {
  const asar = runtime?.asar || runtime?.cliRoot;
  if (!nonEmptyString(asar)) {
    throw new FastLaunchEntryError(
      "fast_runtime_unavailable",
      "Fast launch payload does not identify Paseo's app.asar",
    );
  }
  const cliRoot = path.join(asar, "node_modules", "@getpaseo", "cli");
  return {
    client: path.join(cliRoot, "dist", "utils", "client.js"),
    workspaceResolver: path.join(cliRoot, "dist", "commands", "agent", "run.js"),
    workspaceBuilder: path.join(cliRoot, "dist", "commands", "workspace", "create.js"),
  };
}

async function importPinnedModule(file, missingReason, importReason) {
  if (!existsSync(file)) {
    throw new FastLaunchEntryError(missingReason, `Bundled Paseo internal does not exist: ${file}`);
  }
  try {
    return await import(pathToFileURL(file).href);
  } catch (error) {
    throw new FastLaunchEntryError(
      importReason,
      `Could not import bundled Paseo internal ${file}: ${errorMessage(error)}`,
      { cause: error },
    );
  }
}

/**
 * Load the exact bundled client and workspace helpers required by the bridge.
 */
export async function loadFastLaunchInternals(runtime) {
  const paths = bundledPaths(runtime);
  const clientModule = await importPinnedModule(
    paths.client,
    "fast_bridge_client_missing",
    "fast_bridge_client_import_failed",
  );
  const workspaceResolverModule = await importPinnedModule(
    paths.workspaceResolver,
    "fast_bridge_workspace_resolver_missing",
    "fast_bridge_workspace_resolver_import_failed",
  );
  const workspaceBuilderModule = await importPinnedModule(
    paths.workspaceBuilder,
    "fast_bridge_workspace_builder_missing",
    "fast_bridge_workspace_builder_import_failed",
  );
  if (typeof clientModule.connectToDaemon !== "function") {
    throw new FastLaunchEntryError(
      "fast_bridge_client_export_missing",
      "Bundled client.js does not export connectToDaemon",
    );
  }
  if (typeof workspaceResolverModule.resolveExistingRunWorkspace !== "function") {
    throw new FastLaunchEntryError(
      "fast_bridge_workspace_resolver_export_missing",
      "Bundled agent/run.js does not export resolveExistingRunWorkspace",
    );
  }
  if (typeof workspaceBuilderModule.buildWorkspaceSource !== "function") {
    throw new FastLaunchEntryError(
      "fast_bridge_workspace_builder_export_missing",
      "Bundled workspace/create.js does not export buildWorkspaceSource",
    );
  }
  return {
    connectToDaemon: clientModule.connectToDaemon,
    resolveExistingRunWorkspace: workspaceResolverModule.resolveExistingRunWorkspace,
    buildWorkspaceSource: workspaceBuilderModule.buildWorkspaceSource,
  };
}

function parsePayloadFile(payloadFile) {
  if (!nonEmptyString(payloadFile) || !path.isAbsolute(payloadFile)) {
    throw new FastLaunchEntryError(
      "fast_payload_invalid",
      "Fast launch payload path must be one absolute argv element",
    );
  }
  if (!existsSync(payloadFile)) {
    throw new FastLaunchEntryError("fast_payload_missing", `Fast launch payload does not exist: ${payloadFile}`);
  }
  let raw;
  try {
    raw = readFileSync(payloadFile, "utf8");
  } catch (error) {
    throw new FastLaunchEntryError(
      "fast_payload_unreadable",
      `Could not read fast launch payload: ${errorMessage(error)}`,
      { cause: error },
    );
  }
  try {
    const payload = JSON.parse(raw);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("payload must be an object");
    return payload;
  } catch (error) {
    throw new FastLaunchEntryError(
      "fast_payload_invalid",
      `Fast launch payload is not valid JSON: ${errorMessage(error)}`,
      { cause: error },
    );
  }
}

function validatePayload(payload) {
  const providerModel = asProviderModel(payload.provider, payload.model);
  if (!nonEmptyString(providerModel.provider) || !nonEmptyString(providerModel.model)) {
    throw new FastLaunchEntryError("fast_payload_invalid", "Fast launch payload needs provider and model");
  }
  const prompt = payload.initialPrompt ?? payload.prompt;
  if (!nonEmptyString(prompt)) {
    throw new FastLaunchEntryError("fast_payload_invalid", "Fast launch payload needs an initial prompt");
  }
  if (!nonEmptyString(payload.cwd)) {
    throw new FastLaunchEntryError("fast_payload_invalid", "Fast launch payload needs a working directory");
  }
  return { ...payload, ...providerModel, initialPrompt: prompt };
}

function createAgentOptions(payload, workspace) {
  const options = {
    provider: payload.provider,
    model: payload.model,
    cwd: workspace.cwd,
    initialPrompt: payload.initialPrompt,
    featureValues: { fast_mode: true },
    ...(workspace.id !== undefined ? { workspaceId: workspace.id } : {}),
    ...(workspace.callerAgentId || payload.callerAgentId
      ? { callerAgentId: workspace.callerAgentId || payload.callerAgentId }
      : {}),
    ...(payload.title !== undefined ? { title: payload.title } : {}),
    ...(payload.modeId ?? payload.mode) !== undefined ? { modeId: payload.modeId ?? payload.mode } : {},
    ...(payload.thinkingOptionId ?? payload.thinking) !== undefined
      ? { thinkingOptionId: payload.thinkingOptionId ?? payload.thinking }
      : {},
    ...(payload.env !== undefined ? { env: payload.env } : {}),
    ...(payload.labels !== undefined ? { labels: payload.labels } : {}),
    ...(payload.images !== undefined ? { images: payload.images } : {}),
    ...(payload.outputSchema !== undefined ? { outputSchema: payload.outputSchema } : {}),
  };
  return options;
}

function toRunResult(agent, payload, workspace) {
  if (!agent || typeof agent !== "object" || !nonEmptyString(agent.id)) {
    throw new FastLaunchEntryError(
      "fast_creation_rejected",
      "The daemon accepted no usable agent from the fast create request",
    );
  }
  return {
    agentId: agent.id,
    status: agent.status === "running" ? "running" : "created",
    provider: agent.provider ?? payload.provider,
    cwd: agent.cwd ?? workspace.cwd,
    title: agent.title ?? payload.title ?? "",
  };
}

async function cleanupCreatedWorkspace(client, workspace) {
  if (!workspace?.created || workspace.id === undefined) return null;
  if (typeof client.archiveWorkspace !== "function") {
    return "The bundled daemon client does not expose archiveWorkspace for failed-launch cleanup";
  }
  try {
    await client.archiveWorkspace(workspace.id);
    return null;
  } catch (error) {
    return `Failed to archive workspace ${workspace.id}: ${errorMessage(error)}`;
  }
}

/**
 * Execute a fast launch from a payload object. This is also the unit-test seam for the in-runtime
 * protocol; production callers use runFastLaunchEntry with a payload filename.
 */
export async function createFastAgent(payload, { internals, client } = {}) {
  if (payload?.fast !== true) {
    throw new FastLaunchEntryError("fast_mode_not_requested", "The fast bridge may only create agents for fast === true");
  }
  const valid = validatePayload(payload);
  const loaded = internals ?? await loadFastLaunchInternals(valid.runtime);
  let daemon = client;
  if (!daemon) {
    try {
      daemon = await loaded.connectToDaemon(valid.host ? { host: valid.host } : undefined);
    } catch (error) {
      throw new FastLaunchEntryError(
        "fast_bridge_unavailable",
        `Could not connect to the Paseo daemon: ${errorMessage(error)}`,
        { cause: error },
      );
    }
  }
  if (!daemon || typeof daemon !== "object") {
    throw new FastLaunchEntryError("fast_bridge_unavailable", "The Paseo daemon connection is unavailable");
  }

  let workspace = null;
  // Resolve parentage once, independently from workspace placement. The CLI passes this caller on
  // every create branch; `envForWorkspace` remains an injectable workspace-resolution environment.
  const callerAgentId = clean(
    valid.callerAgentId ?? process.env.PASEO_AGENT_ID ?? valid.envForWorkspace?.PASEO_AGENT_ID,
  );
  try {
    await probeFastCapability(daemon, valid);
    workspace = await resolveRunWorkspace(
      daemon,
      valid,
      valid.cwd,
      {
        env: valid.envForWorkspace ?? process.env,
        callerAgentId,
        resolveExistingRunWorkspace: loaded.resolveExistingRunWorkspace,
        buildWorkspaceSource: loaded.buildWorkspaceSource,
      },
    );
    const agent = await daemon.createAgent(createAgentOptions(valid, workspace));
    return toRunResult(agent, valid, workspace);
  } catch (error) {
    if (error instanceof FastLaunchEntryError && error.reason !== "fast_creation_rejected") {
      throw error;
    }
    const cleanup = await cleanupCreatedWorkspace(daemon, workspace);
    const detail = errorMessage(error);
    throw new FastLaunchEntryError(
      "fast_creation_rejected",
      cleanup ? `${detail}; cleanup: ${cleanup}` : detail,
      { cause: error },
    );
  } finally {
    if (typeof daemon.close === "function") await daemon.close().catch(() => undefined);
  }
}

/**
 * Read one payload file, create one agent, and return the exact run --json row.
 */
export async function runFastLaunchEntry(payloadFile, dependencies) {
  return createFastAgent(parsePayloadFile(payloadFile), dependencies);
}

/**
 * Main entrypoint used by node-entrypoint-runner.js. It writes no diagnostics to stdout.
 */
export async function main(argv = process.argv.slice(2), dependencies) {
  if (!Array.isArray(argv) || argv.length !== 1) {
    throw new FastLaunchEntryError(
      "fast_payload_argv_invalid",
      "Fast launch entry expects exactly one payload filename",
    );
  }
  const result = await runFastLaunchEntry(argv[0], dependencies);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  return result;
}

function isDirectEntry() {
  try {
    return process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isDirectEntry()) {
  void main().catch((error) => {
    const reason = error?.reason || "fast_bridge_failed";
    process.stderr.write(`${FAST_LAUNCH_ERROR}\t${reason}\t${errorMessage(error)}\n`);
    process.exitCode = 1;
  });
}
