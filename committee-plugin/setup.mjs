#!/usr/bin/env node
// Builds the Arbiter panel plugin and installs it into the local Paseo, or reloads it when it is
// already installed. It installs no skills and writes nothing under ~/.committee: the Committee and
// Orchestration skills come from rainxk2/Skills, and the panel reads their config.json.
//
//   node committee-plugin/setup.mjs [--check]

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, copyFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

const PLUGIN = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ID = "committee-plugin";
const PASEO_HOME = process.env.PASEO_HOME || path.join(homedir(), ".paseo");
const CONFIG = path.join(PASEO_HOME, "config.json");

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

// Every argument here is a fixed word or this checkout's own path, so the cmd.exe shell that a
// .cmd file needs on Windows never sees text a person typed.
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

function npm(args) {
  const command = process.platform === "win32" ? "npm.cmd" : "npm";
  const result = spawnSync(command, args, {
    stdio: "inherit",
    shell: process.platform === "win32",
    windowsHide: true,
  });
  if (result.status !== 0) throw new Error(`npm ${args.join(" ")} failed`);
}

function json(text) {
  return JSON.parse(text);
}

function pluginsEnabled() {
  try {
    return json(readFileSync(CONFIG, "utf8")).pluginsEnabled === true;
  } catch {
    return false;
  }
}

async function enablePlugins(paseo) {
  console.log(
    "Plugins are trusted, unsandboxed code: the panel's server part can reach this computer's files,\n" +
      "processes, credentials and network.",
  );
  if (!process.stdin.isTTY) {
    console.log("Plugins are off. Rerun this in a terminal to turn them on.");
    return false;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question("Turn on plugins for this Paseo? [y/N]: "))
    .trim()
    .toLowerCase();
  rl.close();
  if (!["y", "yes", "예", "네"].includes(answer)) return false;
  const config = json(readFileSync(CONFIG, "utf8"));
  const backup = `${CONFIG}.${new Date().toISOString().replace(/[:.]/g, "-")}.bak`;
  copyFileSync(CONFIG, backup);
  config.pluginsEnabled = true;
  writeFileSync(CONFIG, `${JSON.stringify(config, null, 2)}\n`);
  const applied = json(run(paseo, ["reload", "--json"]));
  if (!applied?.appliedPaths?.includes("pluginsEnabled")) {
    throw new Error("Paseo did not apply pluginsEnabled; check `paseo plugin ls`.");
  }
  console.log(`Plugins are on. Previous config: ${backup}`);
  return true;
}

async function main() {
  if (Number(process.versions.node.split(".")[0]) < 24)
    throw new Error("Node.js 24 or newer is required.");
  const paseo = resolvePaseo();
  const status = json(run(paseo, ["daemon", "status", "--json"]));
  if (!status?.daemonVersion)
    throw new Error("The Paseo daemon is not running. Start Paseo, then run this again.");
  const installed = (json(run(paseo, ["plugin", "ls", "--json"])) || []).find(
    (item) => item.id === PLUGIN_ID,
  );
  if (process.argv.includes("--check")) {
    console.log(
      `Paseo ${status.daemonVersion}; plugins ${pluginsEnabled() ? "on" : "off"}; ${PLUGIN_ID} ${installed ? installed.status : "not installed"}`,
    );
    return;
  }

  npm(["ci", "--prefix", PLUGIN]);
  npm(["run", "typecheck", "--prefix", PLUGIN]);

  if (!pluginsEnabled() && !(await enablePlugins(paseo))) {
    console.log("The Arbiter panel was not installed, because plugins are off.");
    process.exitCode = 1;
    return;
  }
  if (installed) {
    if (path.resolve(installed.path).toLowerCase() !== PLUGIN.toLowerCase()) {
      throw new Error(`${PLUGIN_ID} is installed from another folder: ${installed.path}`);
    }
    run(paseo, ["plugin", installed.enabled === false ? "enable" : "reload", PLUGIN_ID, "--json"]);
  } else {
    run(paseo, ["plugin", "install", PLUGIN, "--json"]);
  }
  const current = (json(run(paseo, ["plugin", "ls", "--json"])) || []).find(
    (item) => item.id === PLUGIN_ID,
  );
  if (current?.status !== "running")
    throw new Error(`${PLUGIN_ID} is not running; check \`paseo plugin logs ${PLUGIN_ID}\`.`);
  console.log("The Arbiter panel is ready: open Arbiter in Paseo's sidebar.");
}

main().catch((error) => {
  console.error(`Setup failed: ${error.message}`);
  process.exitCode = 1;
});
