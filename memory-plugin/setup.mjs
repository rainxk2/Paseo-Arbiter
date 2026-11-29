#!/usr/bin/env node
// Installs the Project Memory plugin into the local Paseo, or reloads it when it is already
// installed. Paseo compiles the plugin itself, so nothing is built here. Plugins must already be on
// (committee-plugin/setup.mjs asks and turns them on).
//
//   node memory-plugin/setup.mjs [--check]

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ID = "memory-plugin";

function resolvePaseo() {
  if (process.env.PASEO_CLI && existsSync(process.env.PASEO_CLI)) return process.env.PASEO_CLI;
  const candidates =
    process.platform === "win32"
      ? [
          path.join(
            process.env.LOCALAPPDATA || "",
            "Programs",
            "Paseo",
            "resources",
            "bin",
            "paseo.cmd",
          ),
          path.join(homedir(), ".local", "bin", "paseo.cmd"),
        ]
      : [
          "/Applications/Paseo.app/Contents/Resources/bin/paseo",
          path.join(homedir(), ".local", "bin", "paseo"),
          "/usr/local/bin/paseo",
        ];
  const found = candidates.find((candidate) => candidate && existsSync(candidate));
  if (!found)
    throw new Error("Could not find the paseo CLI. Install Paseo first, or set PASEO_CLI.");
  return found;
}

// Every argument is a fixed word or this checkout's own path, so the cmd.exe shell that a .cmd file
// needs on Windows never sees text a person typed.
function run(command, args) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    shell: process.platform === "win32" && /\.cmd$/i.test(command),
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `${path.basename(command)} ${args.join(" ")} failed:\n${result.stderr || result.stdout}`,
    );
  }
  return result.stdout;
}

const find = (paseo) =>
  (JSON.parse(run(paseo, ["plugin", "ls", "--json"])) || []).find((item) => item.id === PLUGIN_ID);

try {
  const paseo = resolvePaseo();
  const installed = find(paseo);
  if (process.argv.includes("--check")) {
    console.log(`${PLUGIN_ID} ${installed ? installed.status : "not installed"}`);
  } else {
    if (installed && path.resolve(installed.path).toLowerCase() !== PLUGIN.toLowerCase()) {
      throw new Error(`${PLUGIN_ID} is installed from another folder: ${installed.path}`);
    }
    if (installed)
      run(paseo, [
        "plugin",
        installed.enabled === false ? "enable" : "reload",
        PLUGIN_ID,
        "--json",
      ]);
    else run(paseo, ["plugin", "install", PLUGIN, "--json"]);
    if (find(paseo)?.status !== "running") {
      throw new Error(
        `${PLUGIN_ID} is not running; check \`paseo plugin logs ${PLUGIN_ID}\`. Plugins must be on.`,
      );
    }
    console.log(
      "Project Memory is ready: right-click a project in Paseo's sidebar, Open project settings, Memory.",
    );
  }
} catch (error) {
  console.error(`Setup failed: ${error.message}`);
  process.exitCode = 1;
}
