import type { PluginServerContext } from "@getpaseo/plugin/server";
import { readSettingsImpl, writeSettingsImpl } from "./server/committee";
import {
  forgetRemovedProjects,
  groupChatDebateImpl,
  groupChatSendImpl,
  groupChatStopImpl,
  groupChatViewImpl,
} from "./server/groupchat";
import { groupChatDebate, groupChatSend, groupChatStop, groupChatView, readSettings, writeSettings } from "./shared/rpc";

export default function contribute(server: PluginServerContext) {
  server.handle(readSettings, () => readSettingsImpl());
  server.handle(writeSettings, ({ changes }) => writeSettingsImpl(changes));
  // A removed project's rooms are deleted before any room is shown, so a project added again
  // opens an empty chat.
  server.handle(groupChatView, async ({ folder }, { paseo }) => {
    await forgetRemovedProjects(paseo);
    return groupChatViewImpl(folder, paseo);
  });
  server.handle(groupChatSend, ({ folder, text }, { paseo }) => groupChatSendImpl(folder, text, paseo));
  server.handle(groupChatStop, ({ folder }, { paseo }) => groupChatStopImpl(folder, paseo));
  server.handle(groupChatDebate, ({ folder, on, text }, { paseo }) =>
    groupChatDebateImpl(folder, on, text, paseo),
  );
  // Removing a project archives its workspaces first and the project after, so look again a little later.
  server.addHook("workspace.archive.after", async (_event, { paseo }) => {
    for (const wait of [3_000, 15_000, 60_000]) {
      setTimeout(() => void forgetRemovedProjects(paseo).catch(() => {}), wait);
    }
  });
  return () => {};
}
