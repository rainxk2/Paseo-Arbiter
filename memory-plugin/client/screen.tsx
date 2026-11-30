import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import React, { useMemo } from "react";
import { ScrollView, View } from "react-native";
import { ProjectPicker, useProjects } from "./projects";
import { MemorySection } from "./section";

function useStyles(theme: PluginTheme, compact: boolean) {
  return useMemo(
    () => ({
      screen: { flex: 1, backgroundColor: theme.colors.surface0 },
      body: { padding: compact ? 12 : 20, gap: compact ? 10 : 14 },
    }),
    [theme, compact],
  );
}

/**
 * The memory of one project, picked from the host's projects. The same cards as the Memory section
 * in Project settings; this screen is how they reach an app that has no such section.
 */
export function MemoryScreen({ theme, host, layout }: PluginSurfaceProps) {
  const styles = useStyles(theme, layout.compact);
  const state = useProjects();
  const { project } = state;

  return (
    <View style={styles.screen}>
      <ScrollView contentContainerStyle={styles.body}>
        <ProjectPicker theme={theme} state={state} hint="Pick a project to see its memory." />
        {project ? (
          <MemorySection
            // A fresh section per project, so unsaved edits never land in another project's memory.
            key={project.root}
            theme={theme}
            host={host}
            layout={layout}
            projectId={project.id}
            repoRoot={project.root}
          />
        ) : null}
      </ScrollView>
    </View>
  );
}
