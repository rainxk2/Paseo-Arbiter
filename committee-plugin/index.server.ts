import type { PluginServerContext } from "@getpaseo/plugin/server";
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
  writeCrossReviewImpl,
  writeHandoffsImpl,
  writeMaxRoundsImpl,
  writeSettingsImpl,
  writeWorkflowSkillsImpl,
} from "./server/committee";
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
  writeCrossReview,
  writeHandoffs,
  writeMaxRounds,
  writeSettings,
  writeWorkflowSkills,
} from "./shared/rpc";

export default function contribute(server: PluginServerContext) {
  server.handle(readConfigs, () => readConfigsImpl());
  server.handle(writeConfig, ({ name, text }) => writeConfigImpl(name, text));
  server.handle(readSettings, () => readSettingsImpl());
  server.handle(writeSettings, (input) => writeSettingsImpl(input));
  server.handle(writeMaxRounds, (input) => writeMaxRoundsImpl(input));
  server.handle(writeCrossReview, (input) => writeCrossReviewImpl(input));
  server.handle(writeHandoffs, (input) => writeHandoffsImpl(input));
  server.handle(writeWorkflowSkills, (input) => writeWorkflowSkillsImpl(input));
  server.handle(readProviderOptions, (_input, { paseo }) => readProviderOptionsImpl(paseo));
  server.handle(readProviderCapabilities, (input, { paseo }) =>
    readProviderCapabilitiesImpl(paseo, input),
  );
  server.handle(listChains, () => listChainsImpl());
  server.handle(deleteChain, ({ dir }) => deleteChainImpl(dir));
  server.handle(readArtifact, ({ path }) => readArtifactImpl(path));
  server.handle(listArtifacts, ({ dir }) => listArtifactsImpl(dir));
  server.handle(listDirectories, ({ path }) => listDirectoriesImpl(path));
  server.handle(startLoop, (input, { paseo }) => startLoopImpl(input, paseo));
  return () => {};
}
