import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useMutation, useQuery } from "@tanstack/react-query";
import React, { useMemo, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, Text, View } from "react-native";
import { coordinatorView, openCoordinator, type ThreadState } from "../shared/rpc";
import { ProjectPicker, useProjects, type Project } from "./projects";

const STATE_LABEL: Record<ThreadState, string> = {
  working: "Working",
  "needs-you": "Needs you",
  done: "Done",
};

function useStyles(theme: PluginTheme, compact: boolean) {
  return useMemo(
    () => ({
      screen: { flex: 1, backgroundColor: theme.colors.surface0 },
      body: { padding: compact ? 12 : 20, gap: compact ? 10 : 14 },
      card: {
        borderRadius: 10,
        padding: compact ? 10 : 14,
        gap: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
      },
      title: { color: theme.colors.foreground, fontSize: 15, fontWeight: "600" as const },
      text: { color: theme.colors.foreground, fontSize: 14, flex: 1 },
      muted: { color: theme.colors.foregroundMuted, fontSize: 12 },
      danger: { color: theme.colors.statusDanger, fontSize: 13 },
      row: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      open: {
        alignSelf: "flex-start" as const,
        paddingVertical: 8,
        paddingHorizontal: 18,
        borderRadius: 8,
        backgroundColor: theme.colors.accent,
      },
      openText: { color: theme.colors.accentForeground, fontSize: 14, fontWeight: "600" as const },
      state: { fontSize: 12, fontWeight: "600" as const },
      thread: { gap: 4, paddingVertical: 4 },
      question: { color: theme.colors.foregroundMuted, fontSize: 13 },
    }),
    [theme, compact],
  );
}

type Styles = ReturnType<typeof useStyles>;

const stateColor = (theme: PluginTheme, state: ThreadState) =>
  state === "needs-you"
    ? theme.colors.statusWarning
    : state === "working"
      ? theme.colors.foreground
      : theme.colors.foregroundMuted;

/** One project's coordinator: the button that opens its chat, and the chats it started. */
function ProjectCoordinator({
  theme,
  styles,
  project,
  navigation,
}: {
  theme: PluginTheme;
  styles: Styles;
  project: Project;
  navigation: PluginSurfaceProps["navigation"];
}) {
  const view = useRpc(coordinatorView);
  const open = useRpc(openCoordinator);
  const [error, setError] = useState<string | null>(null);
  const query = useQuery({
    queryKey: ["coordinator", project.root],
    queryFn: () => view({ repoRoot: project.root }),
    // Threads start and stop while this screen is open.
    refetchInterval: 10000,
  });
  const opening = useMutation({
    mutationFn: () => open({ repoRoot: project.root }),
    onSuccess: (res) => {
      setError(res.ok ? null : (res.error ?? "The coordinator could not be opened"));
      if (res.ok && res.agentId) navigation?.openAgent({ agentId: res.agentId });
    },
    onError: (e) => setError(String(e)),
  });
  const threads = query.data?.threads ?? [];

  return (
    <>
      {navigation ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => opening.mutate()}
          disabled={opening.isPending}
          style={[styles.open, opening.isPending ? { opacity: 0.6 } : null]}
        >
          <Text style={styles.openText}>
            {opening.isPending ? "Opening" : "Open coordinator chat"}
          </Text>
        </Pressable>
      ) : (
        // An older app cannot open a chat from a plugin screen.
        <Text style={styles.muted}>
          Update the Paseo app to open the coordinator chat from here.
        </Text>
      )}
      {error ? <Text style={styles.danger}>{error}</Text> : null}

      <View style={styles.card}>
        <Text style={styles.title}>Threads</Text>
        {query.isPending ? <ActivityIndicator color={theme.colors.foregroundMuted} /> : null}
        {query.error ? (
          <Text style={styles.danger}>The threads could not be read: {String(query.error)}</Text>
        ) : null}
        {query.data && threads.length === 0 ? (
          <Text style={styles.muted}>The coordinator has not started anything yet.</Text>
        ) : null}
        {threads.map((thread) => {
          const agentId = thread.agentId;
          const line = (
            <>
              <View style={styles.row}>
                <Text style={styles.text}>{thread.title}</Text>
                <Text style={[styles.state, { color: stateColor(theme, thread.state) }]}>
                  {STATE_LABEL[thread.state]}
                </Text>
              </View>
              {thread.questions.map((question) => (
                <Text key={question} style={styles.question}>
                  {question}
                </Text>
              ))}
            </>
          );
          // An older app cannot open a chat from a plugin screen: the row is then only a line.
          return navigation && agentId ? (
            <Pressable
              key={thread.id}
              accessibilityRole="button"
              accessibilityLabel={`Open ${thread.title}`}
              onPress={() => navigation.openAgent({ agentId })}
              style={styles.thread}
            >
              {line}
            </Pressable>
          ) : (
            <View key={thread.id} style={styles.thread}>
              {line}
            </View>
          );
        })}
      </View>
    </>
  );
}

/** The Coordinator screen: pick a project, open its coordinator chat, see the chats it started. */
export function CoordinatorScreen({ theme, layout, navigation }: PluginSurfaceProps) {
  const styles = useStyles(theme, layout.compact);
  const state = useProjects();
  const { project } = state;

  return (
    <View style={styles.screen}>
      <ScrollView contentContainerStyle={styles.body}>
        <ProjectPicker theme={theme} state={state} hint="Pick a project to see its coordinator." />
        {project ? (
          <ProjectCoordinator
            key={project.root}
            theme={theme}
            styles={styles}
            project={project}
            navigation={navigation}
          />
        ) : null}
      </ScrollView>
    </View>
  );
}
