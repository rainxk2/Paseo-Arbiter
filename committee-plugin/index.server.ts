import type { PluginServerContext } from "@getpaseo/plugin/server";
import { readSettingsImpl, writeSettingsImpl } from "./server/committee";
import { groupChatDebateImpl, groupChatSendImpl, groupChatViewImpl } from "./server/groupchat";
import { groupChatDebate, groupChatSend, groupChatView, readSettings, writeSettings } from "./shared/rpc";

export default function contribute(server: PluginServerContext) {
  server.handle(readSettings, () => readSettingsImpl());
  server.handle(writeSettings, ({ changes }) => writeSettingsImpl(changes));
  server.handle(groupChatView, ({ folder }, { paseo }) => groupChatViewImpl(folder, paseo));
  server.handle(groupChatSend, ({ folder, text }, { paseo }) => groupChatSendImpl(folder, text, paseo));
  server.handle(groupChatDebate, ({ folder, on, text }, { paseo }) =>
    groupChatDebateImpl(folder, on, text, paseo),
  );
  return () => {};
}
