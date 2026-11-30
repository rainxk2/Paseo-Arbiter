import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import React, { useMemo, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { listProjects } from "../shared/rpc";

export interface Project {
  id: string;
  name: string;
  root: string;
}

function useStyles(theme: PluginTheme) {
  return useMemo(
    () => ({
      projects: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8 },
      project: { paddingVertical: 8, paddingHorizontal: 14, borderRadius: 8 },
      projectOn: { backgroundColor: theme.colors.accent },
      projectOff: { borderWidth: 1, borderColor: theme.colors.border },
      projectTextOn: { color: theme.colors.accentForeground, fontWeight: "600" as const },
      projectTextOff: { color: theme.colors.foreground },
      muted: { color: theme.colors.foregroundMuted, fontSize: 12 },
      danger: { color: theme.colors.statusDanger, fontSize: 13 },
    }),
    [theme],
  );
}

/** The host's projects and the one picked on this screen. */
export function useProjects() {
  const list = useRpc(listProjects);
  const query = useQuery({ queryKey: ["memory-projects"], queryFn: () => list({}) });
  const [picked, setPicked] = useState<string | null>(null);
  const projects: Project[] = query.data?.projects ?? [];
  const project = projects.find((p) => p.id === picked) ?? null;
  return { query, projects, project, setPicked };
}

/** The project list at the top of the Memory and Coordinator screens. `hint` shows until one is picked. */
export function ProjectPicker({
  theme,
  state,
  hint,
}: {
  theme: PluginTheme;
  state: ReturnType<typeof useProjects>;
  hint: string;
}) {
  const styles = useStyles(theme);
  const { query, projects, project, setPicked } = state;
  return (
    <>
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
            style={[styles.project, p.id === project?.id ? styles.projectOn : styles.projectOff]}
          >
            <Text style={p.id === project?.id ? styles.projectTextOn : styles.projectTextOff}>
              {p.name}
            </Text>
          </Pressable>
        ))}
      </View>
      {projects.length > 0 && !project ? <Text style={styles.muted}>{hint}</Text> : null}
    </>
  );
}
