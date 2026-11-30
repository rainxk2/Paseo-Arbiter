import type { PluginServerContext } from "@getpaseo/plugin/server";
import { chatNote, readMemoryImpl, resolveFlagImpl, saveMemoryImpl } from "./server/memory";
import { listProjects, readMemory, resolveFlag, saveMemory } from "./shared/rpc";

export default function contribute(server: PluginServerContext) {
  server.handle(readMemory, ({ repoRoot }) => readMemoryImpl(repoRoot));
  server.handle(saveMemory, ({ repoRoot, edits }) => saveMemoryImpl(repoRoot, edits));
  server.handle(resolveFlag, ({ repoRoot, id, action }) => resolveFlagImpl(repoRoot, id, action));
  server.handle(listProjects, async (_input, { paseo }) => {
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
  server.addHook("agent.open.before", async ({ request }) => {
    const note = chatNote(request.cwd);
    if (!note) return;
    return { ...request, appendSystemPrompt: [...(request.appendSystemPrompt ?? []), note] };
  });

  return () => {};
}
