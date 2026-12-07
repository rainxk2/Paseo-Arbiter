import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc, useWorkspace, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { Icon, Markdown } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Platform, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { groupChatDebate, groupChatSend, groupChatStop, groupChatView, type ChatMessage, type GroupChatView } from "../shared/rpc";

function useStyles(theme: PluginTheme, compact: boolean) {
  return useMemo(
    () => ({
      screen: { flex: 1, backgroundColor: theme.colors.surface0 },
      members: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 12,
        paddingHorizontal: compact ? 12 : 20,
        paddingVertical: 10,
        borderBottomWidth: 1,
        borderColor: theme.colors.border,
      },
      member: { color: theme.colors.foregroundMuted, fontSize: 12 },
      list: { padding: compact ? 12 : 20, gap: 12 },
      // Model replies take a fixed width so Markdown tables and code blocks have room.
      left: { alignSelf: "flex-start" as const, width: "88%" as const, gap: 4 },
      right: { alignSelf: "flex-end" as const, maxWidth: "82%" as const, gap: 4 },
      name: { color: theme.colors.foreground, fontSize: 12, fontWeight: "600" as const },
      bubble: { borderRadius: 14, paddingVertical: 9, paddingHorizontal: 13 },
      text: { fontSize: 14, lineHeight: 20 },
      tag: { color: theme.colors.foregroundMuted, fontSize: 11 },
      status: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 14,
        paddingHorizontal: compact ? 12 : 20,
        paddingVertical: 8,
        borderTopWidth: 1,
        borderColor: theme.colors.border,
      },
      statusText: { color: theme.colors.foreground, fontSize: 13 },
      composer: {
        flexDirection: "row" as const,
        alignItems: "flex-end" as const,
        gap: 8,
        padding: compact ? 10 : 14,
        borderTopWidth: 1,
        borderColor: theme.colors.border,
      },
      input: {
        flex: 1,
        minHeight: 40,
        maxHeight: 160,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 10,
        paddingHorizontal: 12,
        paddingVertical: 9,
        color: theme.colors.foreground,
        fontSize: 14,
      },
      // The round send / stop button of a Paseo chat.
      round: {
        width: 40,
        height: 40,
        borderRadius: 20,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        backgroundColor: theme.colors.accent,
      },
      ghost: { paddingVertical: 10, paddingHorizontal: 14, borderRadius: 10, borderWidth: 1, borderColor: theme.colors.border },
      ghostText: { color: theme.colors.foreground, fontSize: 14 },
      muted: { color: theme.colors.foregroundMuted, fontSize: 13 },
      danger: { color: theme.colors.statusDanger, fontSize: 13, paddingHorizontal: compact ? 12 : 20 },
    }),
    [theme, compact],
  );
}

type Styles = ReturnType<typeof useStyles>;

/** "작성 중" with three dots that fill in one by one. */
function Typing({ styles }: { styles: Styles }) {
  const [dots, setDots] = useState(1);
  useEffect(() => {
    const timer = setInterval(() => setDots((d) => (d % 3) + 1), 450);
    return () => clearInterval(timer);
  }, []);
  return (
    <Text style={styles.statusText}>
      작성 중<Text style={{ opacity: 1 }}>{".".repeat(dots)}</Text>
      <Text style={{ opacity: 0 }}>{".".repeat(3 - dots)}</Text>
    </Text>
  );
}

function Bubble({
  message,
  view,
  theme,
  styles,
}: {
  message: ChatMessage;
  view: GroupChatView;
  theme: PluginTheme;
  styles: Styles;
}) {
  if (message.from === "andy") {
    return (
      <View style={styles.right}>
        <View style={[styles.bubble, { backgroundColor: view.andyColor || theme.colors.accent }]}>
          <Text selectable style={[styles.text, { color: view.andyColor ? "#FFFFFF" : theme.colors.accentForeground }]}>
            {message.text}
          </Text>
        </View>
        {message.debate ? <Text style={[styles.tag, { alignSelf: "flex-end" }]}>토론</Text> : null}
      </View>
    );
  }
  const color = view.seats.find((s) => s.seat === message.from)?.color ?? "";
  return (
    <View style={styles.left}>
      <Text style={styles.name}>
        {message.name}
        <Text style={styles.tag}>{`  ${message.model}${message.debate ? " · 토론" : ""}`}</Text>
      </Text>
      <View
        style={[
          styles.bubble,
          color
            ? { backgroundColor: color }
            : { backgroundColor: theme.colors.surface1, borderWidth: 1, borderColor: theme.colors.border },
        ]}
      >
        {/* Paseo's own Markdown renderer: tables, bold, lists and code show as in a normal chat. */}
        <Markdown>{message.text}</Markdown>
      </View>
    </View>
  );
}

/** The group chat of one workspace: opened from the new tab menu, next to a new chat. */
export function GroupChatPanel({ theme, layout, workspaceId }: PluginWorkspacePanelProps) {
  const styles = useStyles(theme, layout.compact);
  const folder = useWorkspace(workspaceId, (w) => w.directory);
  const read = useRpc(groupChatView);
  const send = useRpc(groupChatSend);
  const debate = useRpc(groupChatDebate);
  const stop = useRpc(groupChatStop);
  const qc = useQueryClient();
  const queryKey = ["groupchat", folder];
  const query = useQuery({
    queryKey,
    queryFn: () => read({ folder: folder! }),
    enabled: Boolean(folder),
    // Fast while a reply is coming, slower when the room is quiet.
    refetchInterval: (q) => (q.state.data?.round ? 1500 : 5000),
  });
  const [draft, setDraft] = useState("");
  // Where the cursor is, so Tab completes the @name being typed; and where to put it after a completion.
  const cursor = useRef(0);
  const [selection, setSelection] = useState<{ start: number; end: number } | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const after = (res: { ok: boolean; error: string | null }) => {
    setError(res.ok ? null : (res.error ?? "Something went wrong"));
    if (res.ok) setDraft("");
    qc.invalidateQueries({ queryKey });
  };
  const sending = useMutation({
    mutationFn: (text: string) => send({ folder: folder!, text }),
    onSuccess: after,
    onError: (e) => setError(String(e)),
  });
  const stopping = useMutation({
    mutationFn: () => stop({ folder: folder! }),
    onSuccess: (res) => {
      setError(res.ok ? null : (res.error ?? "Something went wrong"));
      qc.invalidateQueries({ queryKey });
    },
    onError: (e) => setError(String(e)),
  });
  const toggling = useMutation({
    mutationFn: (input: { on: boolean; text: string }) => debate({ folder: folder!, ...input }),
    onSuccess: after,
    onError: (e) => setError(String(e)),
  });

  const scroll = useRef<ScrollView>(null);
  const view = query.data;
  const count = view?.messages.length ?? 0;
  // A new message scrolls to the end only while Andy is already at the end; if he scrolled up to
  // read, his view stays where it is.
  const atEnd = useRef(true);
  useEffect(() => {
    if (atEnd.current) scroll.current?.scrollToEnd({ animated: count > 0 });
  }, [count]);

  if (!folder) {
    return (
      <View style={[styles.screen, { padding: 20 }]}>
        <ActivityIndicator color={theme.colors.foregroundMuted} />
      </View>
    );
  }

  const busy = sending.isPending || toggling.isPending;
  const submit = () => {
    const text = draft.trim();
    if (text && !busy) sending.mutate(text);
  };
  // In a browser on a wide screen Enter sends and Shift+Enter makes a new line, as in a normal chat.
  // An Enter that finishes Korean (IME) composition is left alone.
  const enterSends = Platform.OS === "web" && !layout.compact;
  // The @names of the seats in this room, for the hints. A third seat adds its own.
  const handles = (view?.seats ?? []).map((s) => `@${s.handle}`);
  // Tab after the start of a seat's @name ("@c", "@g") completes it ("@claude ", "@gpt ").
  const complete = (caret: number): boolean => {
    const at = Math.min(caret, draft.length);
    const typed = /@(\w+)$/.exec(draft.slice(0, at));
    if (!typed) return false;
    const prefix = typed[1].toLowerCase();
    const handle = (view?.seats ?? []).map((s) => s.handle).find((h) => h.startsWith(prefix));
    if (!handle) return false;
    const start = at - typed[1].length;
    const next = `${draft.slice(0, start)}${handle} ${draft.slice(at)}`;
    const end = start + handle.length + 1;
    setDraft(next);
    cursor.current = end;
    setSelection({ start: end, end });
    return true;
  };
  const onKeyPress = (e: {
    nativeEvent: { key: string; shiftKey?: boolean; isComposing?: boolean; keyCode?: number };
    preventDefault: () => void;
    target?: unknown;
  }) => {
    const k = e.nativeEvent;
    // In a browser, typing moves the caret without a selection event, so the cursor ref can be stale:
    // read the caret from the text box itself when it is there.
    const box = e.target as { selectionEnd?: unknown } | undefined;
    const caret = typeof box?.selectionEnd === "number" ? box.selectionEnd : cursor.current;
    if (k.key === "Tab" && !k.shiftKey && !k.isComposing && complete(caret)) {
      e.preventDefault();
      return;
    }
    if (!enterSends || k.key !== "Enter" || k.shiftKey || k.isComposing || k.keyCode === 229) return;
    e.preventDefault();
    submit();
  };

  return (
    <View style={styles.screen}>
      <View style={styles.members}>
        {view?.seats.map((s) => (
          <Text key={s.seat} style={styles.member}>
            <Text style={{ color: s.color || theme.colors.foreground, fontWeight: "600" }}>{s.name}</Text>
            {` ${s.model} · @${s.handle}`}
          </Text>
        ))}
        {view?.debate ? <Text style={[styles.member, { color: theme.colors.statusWarning }]}>토론 중</Text> : null}
      </View>

      <ScrollView
        ref={scroll}
        contentContainerStyle={styles.list}
        scrollEventThrottle={100}
        onScroll={(e) => {
          const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
          atEnd.current = contentOffset.y + layoutMeasurement.height >= contentSize.height - 40;
        }}
        // Replies lay out after they arrive (Markdown, long text), so the list keeps growing after
        // the first scroll. While at the end, follow it, so the chat opens at the newest message.
        onContentSizeChange={() => {
          if (atEnd.current) scroll.current?.scrollToEnd({ animated: false });
        }}
      >
        {query.isPending ? <ActivityIndicator color={theme.colors.foregroundMuted} /> : null}
        {query.error ? <Text style={styles.muted}>{String(query.error)}</Text> : null}
        {view && view.messages.length === 0 && !view.error ? (
          <Text style={styles.muted}>
            {`아직 대화가 없어요. @ 없이 보내면 모두가 답하고, ${handles.join(", ")} 중 하나를 붙이면 그 모델만 답해요.`}
          </Text>
        ) : null}
        {view?.messages.map((m) => (
          <Bubble key={m.id} message={m} view={view} theme={theme} styles={styles} />
        ))}
      </ScrollView>

      {view?.round ? (
        <View style={styles.status}>
          {view.round.waiting.map((w) => {
            const seat = view.seats.find((s) => s.seat === w.seat);
            return (
              <View key={w.seat} style={{ flexDirection: "row", gap: 6, alignItems: "center" }}>
                <Text style={[styles.statusText, { fontWeight: "600", color: seat?.color || theme.colors.foreground }]}>
                  {seat?.name ?? w.seat}
                </Text>
                {w.status === "writing" ? (
                  <Typing styles={styles} />
                ) : (
                  <Text style={[styles.statusText, { color: theme.colors.statusSuccess }]}>답변 완료</Text>
                )}
              </View>
            );
          })}
        </View>
      ) : null}

      {view?.error ? <Text style={styles.danger}>{view.error}</Text> : null}
      {error ? <Text style={styles.danger}>{error}</Text> : null}

      <View style={styles.composer}>
        <TextInput
          value={draft}
          onChangeText={setDraft}
          placeholder={`메시지 (${handles.join(", ")})`}
          placeholderTextColor={theme.colors.foregroundMuted}
          multiline
          onKeyPress={onKeyPress}
          selection={selection}
          onSelectionChange={(e) => {
            cursor.current = e.nativeEvent.selection.end;
            if (selection) setSelection(undefined);
          }}
          style={styles.input}
        />
        {/* As in a Paseo chat: ↑ sends when there is text; with no text while models answer, ■ stops them. */}
        {draft.trim() ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="보내기"
            disabled={busy}
            onPress={submit}
            style={[styles.round, busy ? { opacity: 0.5 } : null]}
          >
            <Icon name="ArrowUp" size={20} color={theme.colors.accentForeground} />
          </Pressable>
        ) : view?.round ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="멈춤"
            disabled={stopping.isPending}
            onPress={() => stopping.mutate()}
            style={[styles.round, stopping.isPending ? { opacity: 0.5 } : null]}
          >
            <Icon name="Square" size={14} color={theme.colors.accentForeground} />
          </Pressable>
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={view?.debate ? "토론 멈춤" : "토론 시작"}
          disabled={busy}
          onPress={() => toggling.mutate({ on: !view?.debate, text: view?.debate ? "" : draft })}
          style={[styles.ghost, busy ? { opacity: 0.5 } : null]}
        >
          <Text style={styles.ghostText}>{view?.debate ? "토론 멈춤" : "토론 시작"}</Text>
        </Pressable>
      </View>
    </View>
  );
}
