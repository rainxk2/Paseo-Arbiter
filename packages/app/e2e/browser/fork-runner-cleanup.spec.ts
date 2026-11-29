import { expect } from "@playwright/test";
import { test } from "../support/fixtures";
import { openAgentRoute } from "../support/helpers/mock-agent";
import { seedWorkspace, type SeededWorkspace } from "../support/helpers/seed-client";
import {
  expectSubagentRowGone,
  expectSubagentRowVisible,
  openSubagentsTrack,
  seedParentWithCrossWorkspaceSubagent,
  seedParentWithSubagent,
} from "../support/helpers/subagents";

// Fork: the Arbiter runners end their task agents from outside the app, with `paseo archive` and
// `paseo delete`. Those agents must leave the parent's subagent track and close their tabs.
test.describe("Task agents ended by the runners", () => {
  let workspace: SeededWorkspace;

  test.beforeAll(async () => {
    workspace = await seedWorkspace({ repoPrefix: "fork-runner-cleanup-" });
  });

  test.afterAll(async () => {
    await workspace?.cleanup();
  });

  for (const end of ["archive", "delete"] as const) {
    test(`${end} removes a child from the track`, async ({ page }) => {
      const agents = await seedParentWithSubagent(workspace, {
        parentTitle: `Track parent ${end}`,
        childTitle: `Track child ${end}`,
      });
      await openAgentRoute(page, { workspaceId: agents.workspaceId, agentId: agents.parent.id });
      await openSubagentsTrack(page);
      await expectSubagentRowVisible(page, agents.child.id);

      await endAgent(workspace, agents.child.id, end);

      await expectSubagentRowGone(page, agents.child.id);
    });

    test(`${end} closes a child's tab opened from the track`, async ({ page }) => {
      const agents = await seedParentWithSubagent(workspace, {
        parentTitle: `Tab parent ${end}`,
        childTitle: `Tab child ${end}`,
      });
      await openAgentRoute(page, { workspaceId: agents.workspaceId, agentId: agents.parent.id });
      await openSubagentsTrack(page);
      await page.getByTestId(`subagents-track-row-${agents.child.id}`).click();
      const tab = page.getByTestId(`workspace-tab-agent_${agents.child.id}`).first();
      await expect(tab).toBeVisible({ timeout: 30_000 });

      await endAgent(workspace, agents.child.id, end);

      await expect(page.getByTestId(`workspace-tab-agent_${agents.child.id}`)).toHaveCount(0, {
        timeout: 30_000,
      });
    });

    test(`${end} closes a worktree child's tab`, async ({ page }) => {
      const agents = await seedParentWithCrossWorkspaceSubagent(workspace, {
        parentTitle: `Worktree parent ${end}`,
        childTitle: `Worktree child ${end}`,
      });
      await openAgentRoute(page, {
        workspaceId: agents.child.workspaceId,
        agentId: agents.child.id,
      });
      const tab = page.getByTestId(`workspace-tab-agent_${agents.child.id}`).first();
      await expect(tab).toBeVisible({ timeout: 30_000 });

      await endAgent(workspace, agents.child.id, end);

      await expect(page.getByTestId(`workspace-tab-agent_${agents.child.id}`)).toHaveCount(0, {
        timeout: 30_000,
      });
    });
  }
});

async function endAgent(
  workspace: SeededWorkspace,
  agentId: string,
  end: "archive" | "delete",
): Promise<void> {
  if (end === "archive") {
    await workspace.client.archiveAgent(agentId);
  } else {
    await workspace.client.deleteAgent(agentId);
  }
}
