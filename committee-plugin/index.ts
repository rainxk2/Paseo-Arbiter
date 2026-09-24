// Committee — a Paseo surface for the committee / orchestration / loop system.
//
// It adds no state of its own. Everything it shows is read from the files the runners already
// write: `~/.committee/*.json`, `<Documents>/Committee/<project>/judgement-NNN/`, and
// `<Documents>/Orchestration/<project>/run-NNN/`. That is deliberate — the filesystem is the source
// of truth for the whole system, and a plugin that cached it would become a fourth thing that could
// disagree with it.

import type { PluginContext } from "@getpaseo/plugin";
import {
  deleteChainImpl,
  listArtifactsImpl,
  listChainsImpl,
  listDirectoriesImpl,
  readArtifactImpl,
  readProviderCapabilitiesImpl,
  readConfigsImpl,
  readProviderOptionsImpl,
  readSettingsImpl,
  startLoopImpl,
  writeConfigImpl,
  writeMaxRoundsImpl,
  writeSettingsImpl,
  writeWorkflowSkillsImpl,
} from "./committee.server";
import { MainSurface } from "./main.client";
import {
  deleteChain,
  listArtifacts,
  listChains,
  listDirectories,
  readArtifact,
  readProviderCapabilities,
  readConfigs,
  readProviderOptions,
  readSettings,
  startLoop,
  writeConfig,
  writeMaxRounds,
  writeSettings,
  writeWorkflowSkills,
} from "./rpc";

export default function contribute(plugin: PluginContext) {
  plugin.handle(readConfigs, () => readConfigsImpl());
  plugin.handle(writeConfig, ({ name, text }) => writeConfigImpl(name, text));
  plugin.handle(readSettings, () => readSettingsImpl());
  plugin.handle(writeSettings, (input) => writeSettingsImpl(input));
  plugin.handle(writeMaxRounds, (input) => writeMaxRoundsImpl(input));
  plugin.handle(writeWorkflowSkills, (input) => writeWorkflowSkillsImpl(input));
  // The provider catalogue comes from the daemon this plugin is installed on, so the handler needs
  // its `paseo` handle rather than a list compiled here.
  plugin.handle(readProviderOptions, (_input, { paseo }) => readProviderOptionsImpl(paseo));
  plugin.handle(readProviderCapabilities, (input, { paseo }) => readProviderCapabilitiesImpl(paseo, input));
  plugin.handle(listChains, () => listChainsImpl());
  plugin.handle(deleteChain, ({ dir }) => deleteChainImpl(dir));
  plugin.handle(readArtifact, ({ path }) => readArtifactImpl(path));
  plugin.handle(listArtifacts, ({ dir }) => listArtifactsImpl(dir));
  plugin.handle(listDirectories, ({ path }) => listDirectoriesImpl(path));
  plugin.handle(startLoop, (input, { paseo }) => startLoopImpl(input, paseo));

  plugin.addSurface("main", MainSurface);
  plugin.addSidebarItem({
    id: "main",
    title: "Committee",
    icon: "Scale",
    surface: "main",
  });
  plugin.addCommandCenterItem({
    id: "open-committee",
    title: "Open Committee",
    icon: "Scale",
    context: "global",
    onSelect({ openSurface }) {
      openSurface("main");
    },
  });

  // Nothing to clean up: no timers, watchers, or sockets are created here, and a started chain is
  // detached on purpose so it outlives this subprocess.
  return () => {};
}
