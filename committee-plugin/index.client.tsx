import type { PluginClientContext } from "@getpaseo/plugin/client";
import { GroupChatPanel } from "./client/groupchat";
import { MainSurface } from "./client/main";

export default function contribute(client: PluginClientContext) {
  client.addSurface("main", MainSurface);
  client.addSidebarItem({
    id: "main",
    title: "Arbiter",
    icon: "Scale",
    surface: "main",
  });
  client.addCommandCenterItem({
    id: "open-arbiter",
    title: "Open Arbiter",
    icon: "Scale",
    context: "global",
    onSelect({ openSurface }) {
      openSurface("main");
    },
  });
  // In a workspace's new tab menu, next to a new chat: the group chat of that workspace.
  client.addWorkspacePanel({
    id: "group-chat",
    title: "Group Chat",
    icon: "MessagesSquare",
    Component: GroupChatPanel,
  });
  return () => {};
}
