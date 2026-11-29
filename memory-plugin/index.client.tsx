import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { ComponentType } from "react";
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
  const fork = client as PluginClientContext & ForkClient;
  const remove = fork.addProjectSettingsSection?.({
    id: "memory",
    title: "Memory",
    Component: MemorySection,
  });
  return () => remove?.();
}
