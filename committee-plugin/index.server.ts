import type { PluginServerContext } from "@getpaseo/plugin/server";
import { readSettingsImpl, writeSettingsImpl } from "./server/committee";
import {
  forgetRemovedProjects,
  groupChatDebateImpl,
  groupChatSendImpl,
  groupChatStopImpl,
  groupChatViewImpl,
  resumeDebates,
  takeDebateRequests,
} from "./server/groupchat";
import {
  debateRequest,
  groupChatDebate,
  groupChatSend,
  groupChatStop,
  groupChatView,
  readSettings,
  writeSettings,
} from "./shared/rpc";

// The chats that may start a debate: a repo's coordinator (memory-plugin) and the threads it starts
// (the coordinator skill). Group Chat seats and Committee members never start one.
const DEBATERS = ["arbiter-coordinator", "arbiter-thread"];
const mayDebate = (labels: Readonly<Record<string, string>>) => DEBATERS.some((l) => labels[l] !== undefined);

let resumed = false;
function resumeOnce(paseo: Parameters<typeof resumeDebates>[0]): void {
  if (resumed) return;
  resumed = true;
  resumeDebates(paseo);
}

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
  // /debate: the chat is told, in a message, to start the debate with its tool.
  server.handle(debateRequest, async ({ agentId, topic }, { paseo }) => {
    const found = await paseo.agents
      .ref(agentId)
      .refresh()
      .catch(() => null);
    if (!found) return { ok: false, error: "This chat is not known to Paseo." };
    if (!mayDebate(found.agent.labels ?? {})) {
      return { ok: false, error: "/debate works in a coordinator chat and the threads it starts." };
    }
    const asked = topic.trim()
      ? `Andy pressed /debate: "${topic.trim()}".`
      : "Andy pressed /debate with no topic: debate what he asked about last.";
    await paseo.agents.ref(agentId).send(`${asked} Start the debate now, as your skill says (coordinator.mjs debate start).`);
    return { ok: true, error: null };
  });
  // Removing a project archives its workspaces first and the project after, so look again a little later.
  server.addHook("workspace.archive.after", async (_event, { paseo }) => {
    for (const wait of [3_000, 15_000, 60_000]) {
      setTimeout(() => void forgetRemovedProjects(paseo).catch(() => {}), wait);
    }
  });
  // A turn ended: debates the coordinator asked for start now (it ends its turn right after asking),
  // and, the first time, debates that were running when the daemon stopped carry on.
  server.addHook("agent.turn.after", async (_event, { paseo }) => {
    resumeOnce(paseo);
    await takeDebateRequests(paseo);
  });
  return () => {};
}
