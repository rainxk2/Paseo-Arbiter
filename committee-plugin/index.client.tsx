import type { PluginButtonRegistration, PluginClientContext } from "@getpaseo/plugin/client";
import { Platform } from "react-native";
import { GroupChatPanel } from "./client/groupchat";
import { MainSurface } from "./client/main";
import { debateRequest } from "./shared/rpc";

interface MediaQueryLike {
  matches: boolean;
  addEventListener(type: "change", listener: () => void): void;
  removeEventListener(type: "change", listener: () => void): void;
}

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
  // /debate in a coordinator chat or one of its threads: that chat starts a debate on the topic.
  const removeDebate = client.addSlashCommand({
    name: "debate",
    description: "토론해서 정해: the models debate it, and you get a short summary",
    argumentHint: "[topic]",
    context: "agent",
    async onSubmit({ args, agent, rpc }) {
      const res = await rpc(debateRequest, { agentId: agent.id, topic: args });
      if (!res.ok) throw new Error(res.error ?? "The debate could not be started");
    },
  });
  // In a workspace's new tab menu, next to a new chat: the group chat of that workspace.
  client.addWorkspacePanel({
    id: "group-chat",
    title: "Group Chat",
    icon: "MessagesSquare",
    Component: GroupChatPanel,
  });
  // On a phone (or any window narrower than 600) the workspace has no new tab menu, so the group
  // chat is opened from a button in the workspace menu (···) instead. Wider windows keep using the
  // new tab menu, so the button is hidden there.
  const web = globalThis as { matchMedia?: (query: string) => MediaQueryLike };
  const narrow = Platform.OS === "web" && web.matchMedia ? web.matchMedia("(max-width: 599.98px)") : null;
  const isNarrow = () => (narrow ? narrow.matches : Platform.OS !== "web");
  const buttons = new Map<string, PluginButtonRegistration>();
  const addButton = (workspaceId: string) => {
    if (buttons.has(workspaceId)) return;
    buttons.set(
      workspaceId,
      client.addHeaderButton({
        id: "group-chat",
        workspaceId,
        button: {
          title: "Group Chat",
          icon: "MessagesSquare",
          visible: isNarrow(),
          behavior: { kind: "action", onPress: () => client.openPanel("group-chat", { workspaceId }) },
        },
      }),
    );
  };
  const removeButton = (workspaceId: string) => {
    buttons.get(workspaceId)?.remove();
    buttons.delete(workspaceId);
  };
  const onResize = () => {
    for (const b of buttons.values()) b.update({ visible: isNarrow() });
  };
  narrow?.addEventListener("change", onResize);
  let stopped = false;
  client.paseo.workspaces
    .list()
    .then((res) => {
      if (!stopped) for (const w of res.entries) addButton(w.id);
    })
    .catch(() => {});
  const stopUpdates = client.paseo.workspaces.subscribe((update) => {
    if (update.kind === "upsert") addButton(update.workspace.id);
    else removeButton(update.id);
  });
  return () => {
    removeDebate();
    stopped = true;
    stopUpdates();
    narrow?.removeEventListener("change", onResize);
    for (const id of [...buttons.keys()]) removeButton(id);
  };
}
