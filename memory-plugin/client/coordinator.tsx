import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useMutation, useQuery } from "@tanstack/react-query";
import React, { useMemo, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import {
  coordinatorView,
  openCoordinator,
  readChat,
  sendChat,
  type CoordinatorMember,
  type CoordinatorThread,
  type MemberState,
  type RowKind,
  type ThreadState,
} from "../shared/rpc";
import { ProjectPicker, useProjects, type Project } from "./projects";

const GROUPS: { state: ThreadState; label: string }[] = [
  { state: "needs-you", label: "Needs you" },
  { state: "working", label: "Working" },
  { state: "done", label: "Done" },
];

const KIND_LABEL: Record<RowKind, string> = {
  chat: "스레드",
  committee: "Committee",
  orchestration: "Orchestration",
  loop: "Arbiter Loop",
  debate: "토론",
};

const MEMBER_LABEL: Record<MemberState, string> = {
  working: "작성 중…",
  "needs-you": "답변 필요",
  done: "답변 완료",
  error: "멈춤 (오류)",
};

function useStyles(theme: PluginTheme, compact: boolean) {
  return useMemo(
    () => ({
      screen: { flex: 1, backgroundColor: theme.colors.surface0 },
      body: { padding: compact ? 12 : 20, gap: compact ? 10 : 14 },
      header: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      h1: { color: theme.colors.foreground, fontSize: 17, fontWeight: "600" as const },
      group: {
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        overflow: "hidden" as const,
      },
      groupHead: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
        paddingVertical: compact ? 10 : 12,
        paddingHorizontal: compact ? 10 : 14,
        backgroundColor: theme.colors.surface1,
      },
      groupTitle: { color: theme.colors.foreground, fontSize: 14, fontWeight: "600" as const },
      count: { fontSize: 13, fontWeight: "700" as const },
      fold: { color: theme.colors.foregroundMuted, fontSize: 13, width: 14 },
      row: {
        gap: 4,
        paddingVertical: 10,
        paddingHorizontal: compact ? 10 : 14,
        borderTopWidth: 1,
        borderTopColor: theme.colors.border,
      },
      rowLine: { flexDirection: "row" as const, flexWrap: "wrap" as const, alignItems: "center" as const, gap: 6 },
      tag: {
        borderRadius: 6,
        paddingHorizontal: 6,
        paddingVertical: 1,
        borderWidth: 1,
        borderColor: theme.colors.border,
        color: theme.colors.foregroundMuted,
        fontSize: 11,
        fontWeight: "600" as const,
      },
      title: { color: theme.colors.foreground, fontSize: 14, fontWeight: "600" as const, flexShrink: 1 },
      status: { color: theme.colors.foregroundMuted, fontSize: 12 },
      question: { color: theme.colors.foreground, fontSize: 13 },
      member: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 4,
        paddingVertical: 4,
      },
      memberText: { color: theme.colors.foreground, fontSize: 13 },
      muted: { color: theme.colors.foregroundMuted, fontSize: 12 },
      danger: { color: theme.colors.statusDanger, fontSize: 13 },
      empty: { color: theme.colors.foregroundMuted, fontSize: 13, padding: compact ? 10 : 14 },
      button: {
        paddingVertical: 8,
        paddingHorizontal: 14,
        borderRadius: 8,
        backgroundColor: theme.colors.accent,
      },
      buttonText: { color: theme.colors.accentForeground, fontSize: 14, fontWeight: "600" as const },
      ghost: {
        paddingVertical: 7,
        paddingHorizontal: 12,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
      },
      ghostText: { color: theme.colors.foreground, fontSize: 13 },
      bubble: {
        borderRadius: 10,
        paddingVertical: 8,
        paddingHorizontal: 12,
        maxWidth: "92%" as const,
        gap: 2,
      },
      mine: { alignSelf: "flex-end" as const, backgroundColor: theme.colors.accent },
      theirs: { alignSelf: "flex-start" as const, backgroundColor: theme.colors.surface1 },
      mineText: { color: theme.colors.accentForeground, fontSize: 14 },
      theirsText: { color: theme.colors.foreground, fontSize: 14 },
      tool: { color: theme.colors.foregroundMuted, fontSize: 12, alignSelf: "flex-start" as const },
      composer: { flexDirection: "row" as const, gap: 8, alignItems: "flex-end" as const },
      input: {
        flex: 1,
        minHeight: 40,
        maxHeight: 140,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        paddingHorizontal: 10,
        paddingVertical: 8,
        color: theme.colors.foreground,
        fontSize: 14,
      },
    }),
    [theme, compact],
  );
}

type Styles = ReturnType<typeof useStyles>;

const groupColor = (theme: PluginTheme, state: ThreadState) =>
  state === "needs-you" ? theme.colors.statusWarning : state === "working" ? theme.colors.accent : theme.colors.statusSuccess;

const memberColor = (theme: PluginTheme, state: MemberState) =>
  state === "needs-you"
    ? theme.colors.statusWarning
    : state === "error"
      ? theme.colors.statusDanger
      : state === "working"
        ? theme.colors.accent
        : theme.colors.foregroundMuted;

/** What a pressed row or member opens inside the screen. */
type Open = { agentId: string | null; debateId: string | null; title: string };

function MemberLine({
  m,
  theme,
  styles,
  onOpen,
}: {
  m: CoordinatorMember;
  theme: PluginTheme;
  styles: Styles;
  onOpen: (o: Open) => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Open ${m.name}`}
      onPress={() => onOpen({ agentId: m.agentId, debateId: null, title: m.name })}
      style={[styles.member, { paddingLeft: m.depth > 1 ? 22 : 6 }]}
    >
      <Text style={styles.muted}>└</Text>
      <Text style={styles.memberText}>
        {/* "Gemini · Gemini 4 Neon" reads as "Gemini 4 Neon" */}
        {m.model.startsWith(m.name) ? m.model : m.model ? `${m.name} · ${m.model}` : m.name}
      </Text>
      <Text style={[styles.muted, { color: memberColor(theme, m.state) }]}>— {MEMBER_LABEL[m.state]}</Text>
    </Pressable>
  );
}

function Row({
  row,
  theme,
  styles,
  onOpen,
}: {
  row: CoordinatorThread;
  theme: PluginTheme;
  styles: Styles;
  onOpen: (o: Open) => void;
}) {
  const openable = row.agentId || row.debateId;
  const head = (
    <>
      <View style={styles.rowLine}>
        <Text style={styles.tag}>{KIND_LABEL[row.kind]}</Text>
        <Text style={styles.title}>{row.title}</Text>
        {row.status ? <Text style={styles.status}>— {row.status}</Text> : null}
      </View>
      {row.questions.map((q) => (
        <Text key={q} style={styles.question}>
          {q}
        </Text>
      ))}
    </>
  );
  return (
    <View style={styles.row}>
      {openable ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Open ${row.title}`}
          onPress={() => onOpen({ agentId: row.agentId, debateId: row.debateId, title: row.title })}
          style={{ gap: 4 }}
        >
          {head}
        </Pressable>
      ) : (
        head
      )}
      {row.members.map((m) => (
        <MemberLine key={m.agentId} m={m} theme={theme} styles={styles} onOpen={onOpen} />
      ))}
    </View>
  );
}

function Group({
  state,
  label,
  rows,
  theme,
  styles,
  onOpen,
  open,
  setOpen,
}: {
  state: ThreadState;
  label: string;
  rows: CoordinatorThread[];
  theme: PluginTheme;
  styles: Styles;
  onOpen: (o: Open) => void;
  open: boolean;
  setOpen: (open: boolean) => void;
}) {
  return (
    <View style={styles.group}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${open ? "Fold" : "Unfold"} ${label}`}
        onPress={() => setOpen(!open)}
        style={styles.groupHead}
      >
        <Text style={styles.fold}>{open ? "▾" : "▸"}</Text>
        <Text style={styles.groupTitle}>{label}</Text>
        <Text style={[styles.count, { color: groupColor(theme, state) }]}>({rows.length})</Text>
      </Pressable>
      {open
        ? rows.length
          ? rows.map((row) => <Row key={row.id} row={row} theme={theme} styles={styles} onOpen={onOpen} />)
          : <Text style={styles.empty}>없음</Text>
        : null}
    </View>
  );
}

/** One chat (or a whole debate) inside the screen, with a box to write to the chat. */
function ChatView({
  open,
  theme,
  styles,
  navigation,
  onBack,
}: {
  open: Open;
  theme: PluginTheme;
  styles: Styles;
  navigation: PluginSurfaceProps["navigation"];
  onBack: () => void;
}) {
  const read = useRpc(readChat);
  const send = useRpc(sendChat);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const query = useQuery({
    queryKey: ["coordinator-chat", open.agentId, open.debateId],
    queryFn: () => read({ agentId: open.agentId, debateId: open.debateId }),
    refetchInterval: 4000,
  });
  const sending = useMutation({
    mutationFn: (text: string) => send({ agentId: open.agentId!, text }),
    onSuccess: (res) => {
      if (res.ok) {
        setDraft("");
        setError(null);
        void query.refetch();
      } else setError(res.error ?? "Not sent");
    },
    onError: (e) => setError(String(e)),
  });
  const data = query.data;
  const agentId = open.agentId;
  return (
    <>
      <View style={styles.header}>
        <Pressable accessibilityRole="button" accessibilityLabel="Back to the list" onPress={onBack} style={styles.ghost}>
          <Text style={styles.ghostText}>← 목록</Text>
        </Pressable>
        {navigation && agentId ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => navigation.openAgent({ agentId })}
            style={styles.ghost}
          >
            <Text style={styles.ghostText}>Paseo 채팅으로 열기</Text>
          </Pressable>
        ) : null}
      </View>
      <Text style={styles.h1}>{data?.title || open.title}</Text>
      {data?.working ? <Text style={[styles.muted, { color: theme.colors.accent }]}>작성 중…</Text> : null}
      {query.isPending ? <ActivityIndicator color={theme.colors.foregroundMuted} /> : null}
      {data?.error ? <Text style={styles.danger}>{data.error}</Text> : null}
      {data && !data.lines.length && !data.error ? <Text style={styles.muted}>아직 아무것도 없어요.</Text> : null}
      <View style={{ gap: 8 }}>
        {(data?.lines ?? []).map((line, i) =>
          line.from === "tool" ? (
            <Text key={i} style={styles.tool}>
              ⚙ {line.text}
            </Text>
          ) : line.from === "note" ? (
            <Text key={i} style={styles.muted}>
              {line.text}
            </Text>
          ) : (
            <View key={i} style={[styles.bubble, line.from === "andy" ? styles.mine : styles.theirs]}>
              {line.who ? (
                <Text style={[styles.muted, line.from === "andy" ? { color: theme.colors.accentForeground } : null]}>
                  {line.who}
                </Text>
              ) : null}
              <Text selectable style={line.from === "andy" ? styles.mineText : styles.theirsText}>
                {line.text}
              </Text>
            </View>
          ),
        )}
      </View>
      {agentId ? (
        <View style={styles.composer}>
          <TextInput
            value={draft}
            onChangeText={setDraft}
            placeholder="이 채팅에 보내기"
            placeholderTextColor={theme.colors.foregroundMuted}
            multiline
            style={styles.input}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Send"
            disabled={!draft.trim() || sending.isPending}
            onPress={() => sending.mutate(draft.trim())}
            style={[styles.button, !draft.trim() || sending.isPending ? { opacity: 0.5 } : null]}
          >
            <Text style={styles.buttonText}>보내기</Text>
          </Pressable>
        </View>
      ) : null}
      {error ? <Text style={styles.danger}>{error}</Text> : null}
    </>
  );
}

/** One project's coordinator: the button that opens its chat, and everything it started, by state. */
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
  const openRpc = useRpc(openCoordinator);
  const [error, setError] = useState<string | null>(null);
  const [opened, setOpened] = useState<Open | null>(null);
  // Done starts folded; the others open. Kept here so opening a chat and coming back keeps them.
  const [folded, setFolded] = useState<Record<string, boolean>>({ done: true });
  const query = useQuery({
    queryKey: ["coordinator", project.root],
    queryFn: () => view({ repoRoot: project.root }),
    // Threads and members start and stop while this screen is open.
    refetchInterval: 8000,
  });
  const opening = useMutation({
    mutationFn: () => openRpc({ repoRoot: project.root }),
    onSuccess: (res) => {
      setError(res.ok ? null : (res.error ?? "The coordinator could not be opened"));
      if (res.ok && res.agentId) navigation?.openAgent({ agentId: res.agentId });
    },
    onError: (e) => setError(String(e)),
  });
  const rows = query.data?.threads ?? [];

  if (opened) {
    return (
      <ChatView open={opened} theme={theme} styles={styles} navigation={navigation} onBack={() => setOpened(null)} />
    );
  }

  return (
    <>
      <View style={styles.header}>
        <Text style={styles.h1}>{project.name} · 코디네이터</Text>
        {navigation ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => opening.mutate()}
            disabled={opening.isPending}
            style={[styles.button, opening.isPending ? { opacity: 0.6 } : null]}
          >
            <Text style={styles.buttonText}>{opening.isPending ? "여는 중" : "코디네이터 채팅 열기"}</Text>
          </Pressable>
        ) : (
          // An older app cannot open a chat from a plugin screen.
          <Text style={styles.muted}>Paseo 앱을 업데이트하면 여기서 코디네이터 채팅을 열 수 있어요.</Text>
        )}
      </View>
      {error ? <Text style={styles.danger}>{error}</Text> : null}
      {query.isPending ? <ActivityIndicator color={theme.colors.foregroundMuted} /> : null}
      {query.error ? <Text style={styles.danger}>목록을 읽지 못했어요: {String(query.error)}</Text> : null}
      {query.data && rows.length === 0 ? (
        <Text style={styles.muted}>코디네이터가 아직 아무것도 시작하지 않았어요.</Text>
      ) : null}
      {query.data && rows.length
        ? GROUPS.map((g) => (
            <Group
              key={g.state}
              state={g.state}
              label={g.label}
              rows={rows.filter((r) => r.state === g.state)}
              theme={theme}
              styles={styles}
              onOpen={setOpened}
              open={!folded[g.state]}
              setOpen={(o) => setFolded((f) => ({ ...f, [g.state]: !o }))}
            />
          ))
        : null}
      <Text style={styles.muted}>줄을 누르면 그 채팅이 이 화면 안에서 열려요. ▾/▸ 로 접고 펼쳐요.</Text>
    </>
  );
}

/** The Coordinator screen: pick a project, open its coordinator chat, see what it started. */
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
