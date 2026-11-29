import type { PluginServerContext } from "@getpaseo/plugin/server";
import { readSettingsImpl, writeSettingsImpl } from "./server/committee";
import { readSettings, writeSettings } from "./shared/rpc";

export default function contribute(server: PluginServerContext) {
  server.handle(readSettings, () => readSettingsImpl());
  server.handle(writeSettings, ({ changes }) => writeSettingsImpl(changes));
  return () => {};
}
