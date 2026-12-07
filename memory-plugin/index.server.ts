import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  FAST,
  FAST_MARKER,
  coordinatorArchived,
  coordinatorNote,
  forgetRemovedProjects,
  openCoordinatorImpl,
  threadStopped,
} from "./server/coordinator";
import { coordinatorViewImpl, readChatImpl, sendChatImpl } from "./server/screen";
import {
  chatNote,
  readMemoryImpl,
  readNoteImpl,
  resolveFlagImpl,
  saveMemoryImpl,
} from "./server/memory";
import {
  coordinatorView,
  listProjects,
  openCoordinator,
  readMemory,
  readChat,
  readNote,
  resolveFlag,
  saveMemory,
  sendChat,
} from "./shared/rpc";

export default function contribute(server: PluginServerContext) {
  server.handle(readMemory, ({ repoRoot }) => readMemoryImpl(repoRoot));
  server.handle(saveMemory, ({ repoRoot, edits }) => saveMemoryImpl(repoRoot, edits));
  server.handle(resolveFlag, ({ repoRoot, id, action }) => resolveFlagImpl(repoRoot, id, action));
  server.handle(readNote, ({ repoRoot, name }) => readNoteImpl(repoRoot, name));
  // A removed project's coordinator is forgotten before any is shown, so a project added again
  // starts with a new one.
  server.handle(coordinatorView, async ({ repoRoot }, { paseo }) => {
    await forgetRemovedProjects(paseo);
    return coordinatorViewImpl(repoRoot, paseo);
  });
  server.handle(readChat, (input, { paseo }) => readChatImpl(paseo, input));
  server.handle(sendChat, (input, { paseo }) => sendChatImpl(paseo, input));
  server.handle(openCoordinator, ({ repoRoot }, { paseo }) => openCoordinatorImpl(repoRoot, paseo));
  server.handle(listProjects, async (_input, { paseo }) => {
    await forgetRemovedProjects(paseo);
    const { projects } = await paseo.projects.list();
    return {
      projects: projects
        .map((p) => ({
          id: p.projectId,
          name: p.projectCustomName || p.projectDisplayName,
          root: p.projectRootPath,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    };
  });

  // Every Paseo chat that opens in a repo with a memory starts with it. A chat in a worktree gets
  // the memory of its main repo. No memory file, or not a repo: the chat opens as usual.
  // A repo's coordinator chat also gets its role, on every open, so it holds through a compaction.
  server.addHook("agent.open.before", async ({ request }) => {
    const notes = [chatNote(request.cwd), coordinatorNote(request.cwd, request.labels)].filter(
      (note): note is string => Boolean(note),
    );
    if (notes.length === 0) return;
    return { ...request, appendSystemPrompt: [...(request.appendSystemPrompt ?? []), ...notes] };
  });

  // A chat the coordinator skill started with Fast on: see FAST_MARKER.
  server.addHook("agent.create.before", async ({ request }) => {
    if (request.env?.[FAST_MARKER] !== "1") return;
    const { [FAST_MARKER]: _marker, ...env } = request.env;
    return {
      ...request,
      env,
      config: {
        ...request.config,
        providerOptions: { ...request.config.providerOptions, ...FAST },
      },
    };
  });

  // No thread has to remember to report in: the coordinator is told when one stops.
  server.addHook("agent.turn.after", async ({ agent, outcome }, { paseo }) => {
    await threadStopped(agent.id, outcome, paseo);
  });

  server.addHook("agent.archive.after", async ({ agent }) => {
    coordinatorArchived(agent.id);
  });

  // Removing a project archives its workspaces first and the project after, so look again a little later.
  server.addHook("workspace.archive.after", async (_event, { paseo }) => {
    for (const wait of [3_000, 15_000, 60_000]) {
      setTimeout(() => void forgetRemovedProjects(paseo).catch(() => {}), wait);
    }
  });

  return () => {};
}
