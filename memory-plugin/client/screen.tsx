import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import React, { useMemo, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, Text, View } from "react-native";
import { listProjects } from "../shared/rpc";
import { MemorySection } from "./section";

function useStyles(theme: PluginTheme, compact: boolean) {
  return useMemo(() => {
    const pad = compact ? 12 : 20;
    return {
      screen: { flex: 1, backgroundColor: theme.colors.surface0 },
      body: { padding: pad, gap: compact ? 10 : 14 },
      projects: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8 },
      project: { paddingVertical: 8, paddingHorizontal: 14, borderRadius: 8 },
      projectOn: { backgroundColor: theme.colors.accent },
      projectOff: { borderWidth: 1, borderColor: theme.colors.border },
      projectTextOn: { color: theme.colors.accentForeground, fontWeight: "600" as const },
      projectTextOff: { color: theme.colors.foreground },
      muted: { color: theme.colors.foregroundMuted, fontSize: 12 },
      danger: { color: theme.colors.statusDanger, fontSize: 13 },
    };
  }, [theme, compact]);
}

/**
 * The memory of one project, picked from the host's projects. The same cards as the Memory section
 * in Project settings; this screen is how they reach an app that has no such section.
 */
export function MemoryScreen({ theme, host, layout }: PluginSurfaceProps) {
  const styles = useStyles(theme, layout.compact);
  const list = useRpc(listProjects);
  const query = useQuery({ queryKey: ["memory-projects"], queryFn: () => list({}) });
  const [picked, setPicked] = useState<string | null>(null);
  const projects = query.data?.projects ?? [];
  const project = projects.find((p) => p.id === picked) ?? null;

  return (
    <View style={styles.screen}>
      <ScrollView contentContainerStyle={styles.body}>
        {query.isPending ? <ActivityIndicator color={theme.colors.foregroundMuted} /> : null}
        {query.error ? (
          <Text style={styles.danger}>The projects could not be read: {String(query.error)}</Text>
        ) : null}
        {query.data && projects.length === 0 ? (
          <Text style={styles.muted}>No projects yet. Add a project in Paseo first.</Text>
        ) : null}
        <View style={styles.projects}>
          {projects.map((p) => (
            <Pressable
              key={p.id}
              accessibilityRole="button"
              accessibilityLabel={p.name}
              onPress={() => setPicked(p.id)}
              style={[styles.project, p.id === picked ? styles.projectOn : styles.projectOff]}
            >
              <Text style={p.id === picked ? styles.projectTextOn : styles.projectTextOff}>
                {p.name}
              </Text>
            </Pressable>
          ))}
        </View>
        {projects.length > 0 && !project ? (
          <Text style={styles.muted}>Pick a project to see its memory.</Text>
        ) : null}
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
