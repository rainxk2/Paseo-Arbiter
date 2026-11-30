import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { ComponentType } from "react";
import { CoordinatorScreen } from "./client/coordinator";
import { MemoryScreen } from "./client/screen";
import { MemorySection, type MemorySectionProps } from "./client/section";

// The Project settings section is an extension point of the Paseo-Arbiter fork
// (packages/plugin, addProjectSettingsSection). The published @getpaseo/plugin types do not have it.
interface ForkClient {
  addProjectSettingsSection?(contribution: {
    id: string;
    title: string;
    Component: ComponentType<MemorySectionProps>;
  }): () => void;
}

export default function contribute(client: PluginClientContext) {
  // The sidebar screen uses stock Paseo's extension points, so it also shows in an app that is
  // not built from the fork: the browser app at app.paseo.sh that a remote computer loads.
  const removeSurface = client.addSurface("memory", MemoryScreen);
  const removeItem = client.addSidebarItem({
    id: "memory",
    title: "Memory",
    icon: "BookOpen",
    surface: "memory",
  });
  const removeCoordinatorSurface = client.addSurface("coordinator", CoordinatorScreen);
  const removeCoordinatorItem = client.addSidebarItem({
    id: "coordinator",
    title: "Coordinator",
    icon: "Network",
    surface: "coordinator",
  });
  const fork = client as PluginClientContext & ForkClient;
  const removeSection = fork.addProjectSettingsSection?.({
    id: "memory",
    title: "Memory",
    Component: MemorySection,
  });
  return () => {
    removeSection?.();
    removeCoordinatorItem();
    removeCoordinatorSurface();
    removeItem();
    removeSurface();
  };
}
