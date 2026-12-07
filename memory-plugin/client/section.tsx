import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc, type PluginHostProps } from "@getpaseo/plugin/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import React, { useMemo, useState } from "react";
import { ActivityIndicator, Pressable, Text, TextInput, View } from "react-native";
import {
  readMemory,
  readNote,
  resolveFlag,
  saveMemory,
  type EditableSection,
  type MemoryEdit,
  type MemoryItem,
  type MemoryView,
} from "../shared/rpc";

export interface MemorySectionProps extends PluginHostProps {
  projectId: string;
  repoRoot: string;
}

interface Added {
  key: number;
  text: string;
}

/** Andy's unsaved edits. Nothing is written until Save. */
interface Draft {
  goal?: string;
  /** New text of existing entries, by id. */
  texts: Record<string, string>;
  removed: Record<string, true>;
  added: Record<EditableSection, Added[]>;
}

const EMPTY: Draft = { texts: {}, removed: {}, added: { map: [], access: [], decisions: [] } };
let nextKey = 0;

// Colors come from Paseo's theme: unstyled text renders black and disappears in a dark theme, so no
// Text goes without an explicit colour.
function useStyles(theme: PluginTheme, compact: boolean) {
  return useMemo(
    () => ({
      root: { gap: compact ? 10 : 14 },
      card: {
        borderRadius: 10,
        padding: compact ? 10 : 14,
        gap: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
      },
        flag: { borderColor: theme.colors.statusWarning },
      head: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
        flexWrap: "wrap" as const,
      },
      title: { color: theme.colors.foreground, fontSize: 15, fontWeight: "600" as const },
      sub: { color: theme.colors.foreground, fontSize: 13, fontWeight: "600" as const },
      body: { color: theme.colors.foreground, fontSize: 14 },
      muted: { color: theme.colors.foregroundMuted, fontSize: 12 },
      warn: { color: theme.colors.statusWarning, fontSize: 12, fontWeight: "600" as const },
      danger: { color: theme.colors.statusDanger, fontSize: 13 },
      struck: {
        color: theme.colors.foregroundMuted,
        fontSize: 14,
        textDecorationLine: "line-through" as const,
        flex: 1,
      },
      row: { flexDirection: "row" as const, alignItems: "flex-start" as const, gap: 8 },
      grow: { flex: 1, gap: 2 },
      input: {
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 8,
        padding: 8,
        color: theme.colors.foreground,
        fontSize: 14,
      },
      ghost: {
        paddingVertical: 6,
        paddingHorizontal: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
      },
      ghostText: { color: theme.colors.foreground, fontSize: 13 },
      save: {
        alignSelf: "flex-end" as const,
        paddingVertical: 8,
        paddingHorizontal: 18,
        borderRadius: 8,
        backgroundColor: theme.colors.accent,
      },
      saveText: { color: theme.colors.accentForeground, fontSize: 14, fontWeight: "600" as const },
      buttons: { flexDirection: "row" as const, gap: 8, flexWrap: "wrap" as const },
    }),
    [theme, compact],
  );
}

type Styles = ReturnType<typeof useStyles>;

const byLine = (item: { by: string; date: string }) =>
  item.by ? `${item.by}, ${item.date}` : item.date;

function Button({
  styles,
  label,
  onPress,
  disabled,
}: {
  styles: Styles;
  label: string;
  onPress: () => void;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      disabled={disabled}
      style={[styles.ghost, disabled ? { opacity: 0.5 } : null]}
    >
      <Text style={styles.ghostText}>{label}</Text>
    </Pressable>
  );
}

function CardHead({
  styles,
  title,
  changed,
  note,
}: {
  styles: Styles;
  title: string;
  changed?: boolean;
  note?: string;
}) {
  return (
    <View style={styles.head}>
      <Text style={styles.title}>{title}</Text>
      {changed ? <Text style={styles.warn}>Not applied</Text> : null}
      {!changed && note ? <Text style={styles.muted}>{note}</Text> : null}
    </View>
  );
}

/** The entries of one section, each editable, with a way to add one. */
function Entries({
  styles,
  theme,
  section,
  items,
  draft,
  setDraft,
  placeholder,
}: {
  styles: Styles;
  theme: PluginTheme;
  section: EditableSection;
  items: MemoryItem[];
  draft: Draft;
  setDraft: (change: (draft: Draft) => Draft) => void;
  placeholder: string;
}) {
  const added = draft.added[section];
  const setAdded = (next: Added[]) =>
    setDraft((d) => ({ ...d, added: { ...d.added, [section]: next } }));
  return (
    <>
      {items.length === 0 && added.length === 0 ? (
        <Text style={styles.muted}>Nothing here yet.</Text>
      ) : null}
      {items.map((item) => {
        if (draft.removed[item.id]) {
          return (
            <View key={item.id} style={styles.row}>
              <Text style={styles.struck}>{item.text}</Text>
              <Button
                styles={styles}
                label="Undo"
                onPress={() =>
                  setDraft((d) => {
                    const removed = { ...d.removed };
                    delete removed[item.id];
                    return { ...d, removed };
                  })
                }
              />
            </View>
          );
        }
        return (
          <View key={item.id} style={styles.row}>
            <View style={styles.grow}>
              <TextInput
                multiline
                value={draft.texts[item.id] ?? item.text}
                onChangeText={(text) =>
                  setDraft((d) => {
                    const texts = { ...d.texts };
                    if (text === item.text) delete texts[item.id];
                    else texts[item.id] = text;
                    return { ...d, texts };
                  })
                }
                autoCapitalize="none"
                autoCorrect={false}
                style={styles.input}
              />
              <Text style={styles.muted}>{byLine(item)}</Text>
            </View>
            <Button
              styles={styles}
              label="Remove"
              onPress={() =>
                setDraft((d) => ({ ...d, removed: { ...d.removed, [item.id]: true } }))
              }
            />
          </View>
        );
      })}
      {added.map((row) => (
        <View key={row.key} style={styles.row}>
          <View style={styles.grow}>
            <TextInput
              multiline
              value={row.text}
              onChangeText={(text) =>
                setAdded(added.map((r) => (r.key === row.key ? { ...r, text } : r)))
              }
              placeholder={placeholder}
              placeholderTextColor={theme.colors.foregroundMuted}
              autoCapitalize="none"
              autoCorrect={false}
              style={styles.input}
            />
          </View>
          <Button
            styles={styles}
            label="Remove"
            onPress={() => setAdded(added.filter((r) => r.key !== row.key))}
          />
        </View>
      ))}
      <View style={styles.buttons}>
        <Button
          styles={styles}
          label="Add"
          onPress={() => setAdded([...added, { key: (nextKey += 1), text: "" }])}
        />
      </View>
    </>
  );
}

const sectionChanged = (draft: Draft, section: EditableSection, items: MemoryItem[]) =>
  draft.added[section].some((row) => row.text.trim()) ||
  items.some((item) => item.id in draft.texts || draft.removed[item.id]);

function editsOf(draft: Draft, view: MemoryView): MemoryEdit[] {
  const edits: MemoryEdit[] = [];
  if (draft.goal !== undefined && draft.goal.trim() !== view.goal.text) {
    edits.push({ op: "goal", text: draft.goal });
  }
  for (const id of Object.keys(draft.removed)) edits.push({ op: "remove", id });
  for (const [id, text] of Object.entries(draft.texts)) {
    if (!draft.removed[id]) edits.push({ op: "set", id, text });
  }
  for (const section of ["map", "access", "decisions"] as const) {
    for (const row of draft.added[section]) {
      if (row.text.trim()) edits.push({ op: "add", section, text: row.text });
    }
  }
  return edits;
}

const OLD = " Old: ";

function Flags({
  styles,
  view,
  repoRoot,
  onError,
}: {
  styles: Styles;
  view: MemoryView;
  repoRoot: string;
  onError: (error: string | null) => void;
}) {
  const resolve = useRpc(resolveFlag);
  const qc = useQueryClient();
  const act = useMutation({
    mutationFn: (input: { id: string; action: "keep" | "restore" }) =>
      resolve({ repoRoot, ...input }),
    onSuccess: (res) => {
      onError(res.ok ? null : (res.error ?? "That did not work"));
      qc.invalidateQueries({ queryKey: ["memory", repoRoot] });
    },
    onError: (e) => onError(String(e)),
  });
  if (view.flags.length === 0) return null;
  const current = (ref: string) =>
    ref === "Goal"
      ? view.goal.text
      : [...view.map, ...view.access, ...view.decisions].find((item) => item.id === ref)?.text;
  return (
    <View style={[styles.card, styles.flag]}>
      <Text style={styles.title}>
        {view.flags.length === 1
          ? "1 change made while nobody was watching"
          : `${view.flags.length} changes made while nobody was watching`}
      </Text>
      {view.flags.map((flag) => {
        const at = flag.text.indexOf(OLD);
        const old = at < 0 ? flag.text : flag.text.slice(at + OLD.length);
        const now = current(flag.ref);
        return (
          <View key={flag.id} style={{ gap: 4 }}>
            <Text style={styles.muted}>
              {flag.ref} · {byLine(flag)}
            </Text>
            <Text style={styles.body}>New: {now ?? "(removed)"}</Text>
            <Text style={styles.body}>Old: {old}</Text>
            <View style={styles.buttons}>
              <Button
                styles={styles}
                label="Keep new"
                disabled={act.isPending}
                onPress={() => act.mutate({ id: flag.id, action: "keep" })}
              />
              <Button
                styles={styles}
                label="Put old back"
                disabled={act.isPending}
                onPress={() => act.mutate({ id: flag.id, action: "restore" })}
              />
            </View>
          </View>
        );
      })}
    </View>
  );
}

/** The files the coordinator wrote for agents. Andy opens one to read it, or deletes it (on Save). */
function Notes({
  styles,
  view,
  repoRoot,
  draft,
  setDraft,
}: {
  styles: Styles;
  view: MemoryView;
  repoRoot: string;
  draft: Draft;
  setDraft: (change: (draft: Draft) => Draft) => void;
}) {
  const read = useRpc(readNote);
  const [open, setOpen] = useState<string | null>(null);
  const text = useQuery({
    queryKey: ["memory-note", repoRoot, open],
    queryFn: () => read({ repoRoot, name: open ?? "" }),
    enabled: open !== null,
  });
  const changed = view.notes.some((note) => draft.removed[note.id]);
  return (
    <View style={styles.card}>
      <CardHead
        styles={styles}
        title="Notes"
        changed={changed}
        note="Only the coordinator writes these"
      />
      <Text style={styles.muted}>Other files the coordinator wrote for agents to read.</Text>
      {view.notes.length === 0 ? <Text style={styles.muted}>No notes yet.</Text> : null}
      {view.notes.map((note) => {
        if (draft.removed[note.id]) {
          return (
            <View key={note.id} style={styles.row}>
              <Text style={styles.struck}>{note.ref}</Text>
              <Button
                styles={styles}
                label="Undo"
                onPress={() =>
                  setDraft((d) => {
                    const removed = { ...d.removed };
                    delete removed[note.id];
                    return { ...d, removed };
                  })
                }
              />
            </View>
          );
        }
        const shown = open === note.ref;
        return (
          <View key={note.id} style={{ gap: 6 }}>
            <View style={styles.row}>
              <View style={styles.grow}>
                <Text style={styles.sub}>{note.ref}</Text>
                <Text style={styles.body}>{note.text}</Text>
                <Text style={styles.muted}>{byLine(note)}</Text>
              </View>
              <Button
                styles={styles}
                label={shown ? "Close" : "Open"}
                onPress={() => setOpen(shown ? null : note.ref)}
              />
              <Button
                styles={styles}
                label="Delete"
                onPress={() =>
                  setDraft((d) => ({ ...d, removed: { ...d.removed, [note.id]: true } }))
                }
              />
            </View>
            {shown && text.data ? (
              <Text selectable style={text.data.ok ? styles.body : styles.danger}>
                {text.data.ok ? text.data.text.trimEnd() : text.data.error}
              </Text>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

/**
 * The runs and judgements in progress. The Orchestrator and the Arbiter write these lines; Andy can
 * delete one (on Save) that was left behind by a run that stopped.
 */
function Work({
  styles,
  view,
  draft,
  setDraft,
}: {
  styles: Styles;
  view: MemoryView;
  draft: Draft;
  setDraft: (change: (draft: Draft) => Draft) => void;
}) {
  const changed = view.work.some((item) => draft.removed[item.id]);
  return (
    <View style={styles.card}>
      <CardHead
        styles={styles}
        title="Ongoing work"
        changed={changed}
        note="The Orchestrator and Arbiter write these"
      />
      {view.work.length === 0 ? <Text style={styles.muted}>Nothing is running.</Text> : null}
      {view.work.map((item) => {
        if (draft.removed[item.id]) {
          return (
            <View key={item.id} style={styles.row}>
              <Text style={[styles.struck, styles.grow]}>{item.text}</Text>
              <Button
                styles={styles}
                label="Undo"
                onPress={() =>
                  setDraft((d) => {
                    const removed = { ...d.removed };
                    delete removed[item.id];
                    return { ...d, removed };
                  })
                }
              />
            </View>
          );
        }
        return (
          <View key={item.id} style={styles.row}>
            <View style={[styles.grow, { gap: 2 }]}>
              <Text style={styles.body}>{item.text}</Text>
              <Text style={styles.muted}>
                {byLine(item)} · {item.ref}
              </Text>
            </View>
            <Button
              styles={styles}
              label="Delete"
              onPress={() =>
                setDraft((d) => ({ ...d, removed: { ...d.removed, [item.id]: true } }))
              }
            />
          </View>
        );
      })}
    </View>
  );
}
export function MemorySection({ theme, layout, repoRoot }: MemorySectionProps) {
  const styles = useStyles(theme, layout.compact);
  const read = useRpc(readMemory);
  const save = useRpc(saveMemory);
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: ["memory", repoRoot],
    queryFn: () => read({ repoRoot }),
    // Agents change the memory while this screen is open.
    refetchInterval: 15000,
  });
  const [draft, setDraftState] = useState<Draft>(EMPTY);
  const [error, setError] = useState<string | null>(null);
  const setDraft = (change: (draft: Draft) => Draft) => setDraftState(change);
  const view = query.data;
  const edits = view ? editsOf(draft, view) : [];
  const saving = useMutation({
    mutationFn: () => save({ repoRoot, edits }),
    onSuccess: async (res) => {
      setError(res.ok ? null : (res.error ?? "The save failed"));
      if (!res.ok) return;
      await qc.invalidateQueries({ queryKey: ["memory", repoRoot] });
      setDraftState(EMPTY);
    },
    onError: (e) => setError(String(e)),
  });

  if (query.isLoading) return <ActivityIndicator color={theme.colors.foregroundMuted} />;
  if (!view) {
    return <Text style={styles.danger}>The memory could not be read: {String(query.error)}</Text>;
  }

  const goalChanged = draft.goal !== undefined && draft.goal.trim() !== view.goal.text;
  const mapChanged =
    sectionChanged(draft, "map", view.map) || sectionChanged(draft, "access", view.access);
  const decisionsChanged = sectionChanged(draft, "decisions", view.decisions);
  const kit = { styles, theme, draft, setDraft };

  return (
    <View style={styles.root}>
      <Text style={styles.muted}>
        {view.exists
          ? `Every agent in this repo reads this before it starts. File: ${view.file}`
          : `No memory yet for this repo. It is created at ${view.file} when you save.`}
      </Text>

      <Flags styles={styles} view={view} repoRoot={repoRoot} onError={setError} />

      <View style={styles.card}>
        <CardHead
          styles={styles}
          title="Goal"
          changed={goalChanged}
          note={view.goal.text ? byLine(view.goal) : undefined}
        />
        <TextInput
          multiline
          value={draft.goal ?? view.goal.text}
          onChangeText={(goal) => setDraft((d) => ({ ...d, goal }))}
          placeholder="What the project is for, and what done means."
          placeholderTextColor={theme.colors.foregroundMuted}
          style={[styles.input, { minHeight: 64 }]}
        />
      </View>

      <View style={styles.card}>
        <CardHead styles={styles} title="Map" changed={mapChanged} />
        <Text style={styles.muted}>Where each part lives and how the parts connect.</Text>
        <Entries
          {...kit}
          section="map"
          items={view.map}
          placeholder="API server: server/, talks to the game client over HTTP"
        />
        <Text style={styles.sub}>Access</Text>
        <Text style={styles.muted}>
          How to reach each machine or service, and where its key is kept. Never the key itself.
        </Text>
        <Entries
          {...kit}
          section="access"
          items={view.access}
          placeholder="Server: SSH as deploy, key file at C:\Users\...\.ssh\name"
        />
      </View>

      <View style={styles.card}>
        <CardHead
          styles={styles}
          title="Decisions"
          changed={decisionsChanged}
          note={view.decisions.length ? String(view.decisions.length) : undefined}
        />
        <Entries
          {...kit}
          section="decisions"
          items={view.decisions}
          placeholder="What was decided, and why"
        />
      </View>

      <Notes styles={styles} view={view} repoRoot={repoRoot} draft={draft} setDraft={setDraft} />

      <Work styles={styles} view={view} draft={draft} setDraft={setDraft} />

      {error ? <Text style={styles.danger}>{error}</Text> : null}
      {edits.length > 0 ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => saving.mutate()}
          disabled={saving.isPending}
          style={[styles.save, saving.isPending ? { opacity: 0.6 } : null]}
        >
          <Text style={styles.saveText}>{saving.isPending ? "Saving" : "Save"}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}
