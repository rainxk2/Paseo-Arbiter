// Ordinary-process side of the opt-in fast-mode bridge.

import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FAST_LAUNCH_ERROR } from "./fast-launch-protocol.mjs";
import { parseJsonObject, resolvePaseoRuntime, TransportError } from "./paseo-transport.mjs";

export const FAST_ENTRY_FILENAME = "fast-launch-entry.mjs";
export { FAST_LAUNCH_ERROR };
// Keep the old export name for callers that imported the marker before it was shared.
export const FAST_BRIDGE_ERROR_PREFIX = FAST_LAUNCH_ERROR;

export class FastLaunchError extends TransportError {
  constructor(reason, message, options = {}) {
    super(reason, message);
    if (options.cause !== undefined) this.cause = options.cause;
    this.name = "FastLaunchError";
  }
}

function errorMessage(error) {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object" && typeof error.message === "string") return error.message;
  return String(error);
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Build the JSON payload consumed by fast-launch-entry.mjs. The initial prompt is deliberately
 * retained only here; the child argv contains the payload filename, never the prompt.
 */
export function createFastLaunchPayload(options, runtime, entryPath) {
  const prompt = options?.initialPrompt ?? options?.prompt;
  if (!nonEmptyString(prompt)) {
    throw new FastLaunchError("fast_payload_invalid", "Fast launch requires a non-empty initial prompt");
  }
  if (!runtime || !nonEmptyString(runtime.asar ?? runtime.cliRoot)) {
    throw new FastLaunchError("fast_runtime_unavailable", "Fast launch has no resolved Paseo app.asar");
  }
  return {
    ...options,
    initialPrompt: prompt,
    runtime: {
      asar: runtime.asar ?? runtime.cliRoot,
      cliRoot: runtime.cliRoot ?? runtime.asar,
    },
    entryPath,
  };
}

export function parseBridgeFailure(stderr) {
  const text = String(stderr || "");
  const match = text.match(new RegExp(`${FAST_LAUNCH_ERROR}\\t([^\\t\\r\\n]+)\\t([^\\r\\n]*)`));
  if (!match) return null;
  return { reason: match[1], message: match[2] || "Fast launch bridge failed" };
}

function waitForBridge(child, timeoutMs = 0) {
  return new Promise((resolve) => {
    let out = "";
    let err = "";
    let settled = false;
    let timer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ ...result, out, err });
    };
    child.stdout?.on("data", (data) => (out += data));
    child.stderr?.on("data", (data) => (err += data));
    child.on("error", (error) => finish({ code: -1, error }));
    child.on("close", (code) => finish({ code }));
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        try {
          child.kill?.();
        } catch {
          /* the bridge may have exited while the timeout was firing */
        }
        finish({ code: null, timedOut: true });
      }, timeoutMs);
    }
  });
}

function validateRunResult(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return nonEmptyString(value.agentId) &&
    nonEmptyString(value.status) &&
    nonEmptyString(value.provider) &&
    nonEmptyString(value.cwd) &&
    typeof value.title === "string";
}

/**
 * Spawn the pinned in-runtime entry and parse its one run --json-shaped object.
 *
 * The second argument is intentionally injectable for no-agent tests: `resolveRuntime`, `spawn`,
 * and `payloadDirectory` can observe the exact launch vector without touching a live daemon.
 */
export async function launchFastAgent(options = {}, dependencies = {}) {
  if (options.fast !== true) {
    throw new FastLaunchError("fast_mode_not_requested", "The fast bridge may only be called for fast === true");
  }
  const resolveRuntime = dependencies.resolveRuntime ?? resolvePaseoRuntime;
  let runtime;
  try {
    runtime = await resolveRuntime(dependencies.runtimeOptions);
  } catch (error) {
    throw new FastLaunchError(
      error?.reason || "fast_runtime_unavailable",
      errorMessage(error),
      { cause: error },
    );
  }

  // URL.pathname is not a usable Windows path when the module is imported from a drive letter.
  const entry = dependencies.entryPath ?? fileURLToPath(new URL(`./${FAST_ENTRY_FILENAME}`, import.meta.url));
  const payload = createFastLaunchPayload(options, runtime, entry);

  const payloadDirectory = dependencies.payloadDirectory
    ? path.resolve(dependencies.payloadDirectory)
    : mkdtempSync(path.join(os.tmpdir(), "paseo-fast-launch-"));
  if (dependencies.payloadDirectory) mkdirSync(payloadDirectory, { recursive: true });
  const payloadFile = dependencies.payloadFile ?? path.join(payloadDirectory, "payload.json");
  if (dependencies.payloadFile) mkdirSync(path.dirname(payloadFile), { recursive: true });
  writeFileSync(payloadFile, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });

  const args = [runtime.runner, "node-script", entry, path.resolve(payloadFile)];
  const childEnv = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: "1",
  };
  let child;
  try {
    const spawnProcess = dependencies.spawn ?? spawn;
    child = spawnProcess(runtime.exe, args, {
      shell: false,
      windowsHide: true,
      env: childEnv,
      ...(dependencies.cwd ? { cwd: dependencies.cwd } : {}),
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    if (!dependencies.keepPayload) {
      rmSync(payloadFile, { force: true });
      if (!dependencies.payloadDirectory) rmSync(payloadDirectory, { recursive: true, force: true });
    }
    throw new FastLaunchError("fast_bridge_unavailable", `Could not spawn Paseo fast bridge: ${errorMessage(error)}`, { cause: error });
  }

  try {
    const result = await waitForBridge(child, dependencies.timeoutMs ?? 0);
    if (result.timedOut) {
      throw new FastLaunchError("fast_bridge_timeout", "Paseo fast bridge did not finish before its timeout");
    }
    if (result.error) {
      throw new FastLaunchError("fast_bridge_unavailable", errorMessage(result.error), { cause: result.error });
    }
    if (result.code !== 0) {
      const failure = parseBridgeFailure(result.err);
      throw new FastLaunchError(
        failure?.reason || "fast_bridge_unavailable",
        failure?.message || result.err.trim() || `Paseo fast bridge exited with code ${result.code}`,
      );
    }
    const parsed = parseJsonObject(result.out);
    if (!validateRunResult(parsed)) {
      throw new FastLaunchError(
        "fast_bridge_output_invalid",
        "Paseo fast bridge did not return one run --json-shaped object",
      );
    }
    return parsed;
  } finally {
    if (!dependencies.keepPayload) {
      rmSync(payloadFile, { force: true });
      if (!dependencies.payloadDirectory) rmSync(payloadDirectory, { recursive: true, force: true });
    }
  }
}

export const launchPaseoFast = launchFastAgent;
export const runFastLaunch = launchFastAgent;
