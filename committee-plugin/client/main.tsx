import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import React, { useMemo, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import {
  MAX_ROUNDS,
  MIN_ROUNDS,
  deleteChain,
  listArtifacts,
  listChains,
  listDirectories,
  readArtifact,
  readProviderCapabilities,
  readProviderOptions,
  readSettings,
  startLoop,
  writeMaxRounds,
  writeSettings,
  writeWorkflowSkills,
} from "../shared/rpc";

type Tab = "chains" | "committee" | "orchestration" | "start";
type Layout = PluginSurfaceProps["layout"];

// Colors come from Paseo's theme: unstyled text renders black
// and disappears in a dark theme, so no Text goes without an explicit colour.
function useStyles(theme: PluginTheme, layout: Layout) {
  const pad = layout.compact ? 12 : 20;
  return useMemo(
    () => ({
      pad,
      screen: { flex: 1, backgroundColor: theme.colors.surface0 },
      body: { padding: pad, gap: layout.compact ? 10 : 14 },
      tabs: { flexDirection: "row" as const, gap: 8, padding: pad, paddingBottom: 0 },
      tab: { paddingVertical: 8, paddingHorizontal: 14, borderRadius: 8 },
      tabOn: { backgroundColor: theme.colors.accent },
      tabOff: { backgroundColor: "transparent" },
      tabTextOn: { color: theme.colors.accentForeground, fontWeight: "600" as const },
      tabTextOff: { color: theme.colors.foregroundMuted },
      h1: {
        color: theme.colors.foreground,
        fontSize: layout.compact ? 18 : 22,
        fontWeight: "700" as const,
      },
      h2: {
        color: theme.colors.foreground,
        fontSize: layout.compact ? 15 : 17,
        fontWeight: "600" as const,
      },
      body1: { color: theme.colors.foreground, fontSize: 14 },
      muted: { color: theme.colors.foregroundMuted, fontSize: 12 },
      danger: { color: theme.colors.statusDanger, fontSize: 13 },
      card: {
        borderRadius: 10,
        padding: layout.compact ? 10 : 14,
        gap: 6,
        borderWidth: 1,
        borderColor: theme.colors.border,
      },
      row: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
        flexWrap: "wrap" as const,
      },
      button: {
        paddingVertical: 10,
        paddingHorizontal: 16,
        borderRadius: 8,
        backgroundColor: theme.colors.accent,
      },
      buttonText: {
        color: theme.colors.accentForeground,
        fontWeight: "600" as const,
        fontSize: 14,
      },
      ghost: {
        paddingVertical: 8,
        paddingHorizontal: 12,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
      },
      ghostText: { color: theme.colors.foreground, fontSize: 13 },
      input: {
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 8,
        padding: 10,
        color: theme.colors.foreground,
        fontSize: 13,
      },
      mono: {
        color: theme.colors.foreground,
        fontSize: 12,
        fontFamily: layout.platform === "ios" ? "Menlo" : "monospace",
      },
    }),
    [theme, layout.compact, layout.platform, pad],
  );
}

type Styles = ReturnType<typeof useStyles>;

/**
 * An `open` judgement is one with no terminal file — which covers both a round happening right now
 * and one abandoned months ago. The listing cannot tell those apart and should not guess, so it
 * prints when the directory last changed and lets the reader decide.
 */
function ago(iso: string, now: number): string {
  if (!iso) return "";
  const ms = now - Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const min = Math.round(ms / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return `${Math.round(hr / 24)}d ago`;
}

/**
 * The words the runners write, as words a reader recognises.
 *
 * These come out of terminal files and directory names in the runners' own vocabulary — lowercase,
 * hyphenated, sometimes cryptic. Mapping them explicitly rather than capitalising mechanically keeps
 * `failed-procedural` from surfacing as "Failed procedural", which reads like a typo.
 */
const STATUS_LABELS: Record<string, string> = {
  shipped: "Shipped",
  "shipped-unverified": "Shipped (unverified)",
  escalated: "Escalated",
  converged: "Converged",
  "failed-procedural": "Failed (procedural)",
  "needs-evidence": "Needs evidence",
  stopped: "Stopped",
  verdict: "Verdict",
  handoff: "Handoff",
  error: "Error",
  open: "Open",
  unknown: "Unknown",
  unreadable: "Unreadable",
};

const statusLabel = (raw: string) =>
  STATUS_LABELS[raw] ?? (raw ? raw.charAt(0).toUpperCase() + raw.slice(1) : "Unknown");

function Pill({ label, styles, theme }: { label: string; styles: Styles; theme: PluginTheme }) {
  // Tone is read from the runner's own value, not from the displayed text: capitalising the label
  // once broke this test silently when it still matched on what was shown.
  // An empty value reads as "Unknown", so it has to carry Unknown's colour too — otherwise the word
  // and the colour disagree about the same thing.
  const bad = !label || /error|failed|stopped|unknown|unreadable/.test(label);
  const shown = statusLabel(label);
  return (
    <View
      style={{
        paddingVertical: 3,
        paddingHorizontal: 8,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: bad ? theme.colors.statusDanger : theme.colors.foregroundMuted,
      }}
    >
      <Text style={bad ? styles.danger : styles.muted}>{shown}</Text>
    </View>
  );
}

function Button({
  label,
  onPress,
  styles,
  ghost,
  busy,
  disabled,
}: {
  label: string;
  onPress: () => void;
  styles: Styles;
  ghost?: boolean;
  busy?: boolean;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      disabled={busy || disabled}
      style={[ghost ? styles.ghost : styles.button, busy || disabled ? { opacity: 0.5 } : null]}
    >
      <Text style={ghost ? styles.ghostText : styles.buttonText}>{busy ? "…" : label}</Text>
    </Pressable>
  );
}

// ---------------------------------------------------------------- artifact viewer

function ArtifactView({
  dir,
  styles,
  theme,
  onClose,
}: {
  dir: string;
  styles: Styles;
  theme: PluginTheme;
  onClose: () => void;
}) {
  const list = useRpc(listArtifacts);
  const read = useRpc(readArtifact);
  const [open, setOpen] = useState<string | null>(null);

  const files = useQuery({ queryKey: ["artifacts", dir], queryFn: () => list({ dir }) });
  const content = useQuery({
    queryKey: ["artifact", open],
    queryFn: () => read({ path: open as string }),
    enabled: open !== null,
  });

  return (
    <View style={{ gap: 10 }}>
      <View style={styles.row}>
        <Button label="← Back" onPress={onClose} styles={styles} ghost />
        <Text style={styles.muted} numberOfLines={1}>
          {dir}
        </Text>
      </View>

      {files.isPending ? <ActivityIndicator color={theme.colors.foregroundMuted} /> : null}
      {files.error ? <Text style={styles.danger}>{String(files.error)}</Text> : null}

      <View style={styles.row}>
        {(files.data?.entries ?? []).map((f) => (
          <Pressable
            key={f.path}
            accessibilityRole="button"
            accessibilityLabel={`Open ${f.name}`}
            onPress={() => setOpen(f.path)}
            style={[styles.ghost, open === f.path ? { borderColor: theme.colors.accent } : null]}
          >
            <Text style={styles.ghostText}>{f.name}</Text>
          </Pressable>
        ))}
      </View>

      {open ? (
        <View style={styles.card}>
          {content.isPending ? <ActivityIndicator color={theme.colors.foregroundMuted} /> : null}
          {content.error ? <Text style={styles.danger}>{String(content.error)}</Text> : null}
          {content.data ? <Text style={styles.mono}>{content.data.text}</Text> : null}
        </View>
      ) : (
        <Text style={styles.muted}>Pick a file to read it.</Text>
      )}
    </View>
  );
}

// ---------------------------------------------------------------- chains

/**
 * Two presses, not one.
 *
 * There is no confirmation dialog here, and the thing behind this button is a record of work that
 * no longer exists anywhere else — judgements are not in git. So the first press only arms it, and
 * the label says exactly what is about to go.
 */
function DeleteButton({
  what,
  onConfirm,
  styles,
  theme,
  busy,
}: {
  what: string;
  onConfirm: () => void;
  styles: Styles;
  theme: PluginTheme;
  busy?: boolean;
}) {
  const [armed, setArmed] = useState(false);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={armed ? `Confirm deleting ${what}` : `Delete ${what}`}
      disabled={busy}
      onPress={() => {
        if (armed) {
          onConfirm();
          setArmed(false);
        } else {
          setArmed(true);
        }
      }}
      onBlur={() => setArmed(false)}
      // Red at rest, not only once armed: this is the one control here that destroys something, and
      // it should read that way before it is touched. Arming is carried by the label instead.
      style={[
        styles.ghost,
        { borderColor: theme.colors.statusDanger },
        busy ? { opacity: 0.5 } : null,
      ]}
    >
      <Text style={[styles.danger, armed ? { fontWeight: "600" } : null]}>
        {busy ? "…" : armed ? `Delete ${what} — tap again` : "Delete"}
      </Text>
    </Pressable>
  );
}

function Chains({ styles, theme }: { styles: Styles; theme: PluginTheme }) {
  const list = useRpc(listChains);
  const del = useRpc(deleteChain);
  const qc = useQueryClient();
  const [viewing, setViewing] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const remove = useMutation({
    mutationFn: (v: { dir: string; what: string }) => del({ dir: v.dir }),
    onSuccess: (res, v) => {
      setNote(
        res.ok
          ? `deleted ${v.what} — ${res.removed} file${res.removed === 1 ? "" : "s"}`
          : (res.error ?? "failed"),
      );
      if (res.ok) {
        // The viewer may be showing what was just removed.
        setViewing((cur) => (cur && cur.startsWith(v.dir) ? null : cur));
        qc.invalidateQueries({ queryKey: ["chains"] });
      }
    },
    onError: (e) => setNote(String(e)),
  });

  // Polled rather than pushed: a chain writes files as it goes, and this is a plugin reading them,
  // not a second source of truth. Ten seconds is well inside how fast a round moves.
  const chains = useQuery({
    queryKey: ["chains"],
    queryFn: () => list({}),
    refetchInterval: 10_000,
  });

  if (viewing) {
    return (
      <ArtifactView dir={viewing} styles={styles} theme={theme} onClose={() => setViewing(null)} />
    );
  }

  const projects = chains.data?.projects ?? [];
  // Stamped once per render off the query's own timestamp, so every row on screen is measured from
  // the same moment rather than from whenever each one happened to be laid out.
  const now = chains.dataUpdatedAt || Date.now();

  return (
    <View style={{ gap: 12 }}>
      <View style={styles.row}>
        <Text style={styles.h1}>Chains</Text>
        <Button label="Refresh" onPress={() => chains.refetch()} styles={styles} ghost />
        {note ? (
          <Text style={note.startsWith("deleted") ? styles.muted : styles.danger}>{note}</Text>
        ) : null}
      </View>

      {chains.isPending ? <ActivityIndicator color={theme.colors.foregroundMuted} /> : null}
      {chains.error ? <Text style={styles.danger}>{String(chains.error)}</Text> : null}
      {!chains.isPending && projects.length === 0 ? (
        <Text style={styles.muted}>No judgements or runs yet. Start one from the Start tab.</Text>
      ) : null}

      {projects.map((p) => (
        <View key={p.name} style={styles.card}>
          <View style={styles.row}>
            <Text style={styles.h2}>{p.name}</Text>
            <Text style={styles.muted}>{ago(p.lastActivity, now)}</Text>
            <DeleteButton
              what={`all of ${p.name}`}
              busy={remove.isPending}
              onConfirm={() =>
                remove.mutate({
                  dir:
                    p.judgements[0]?.dir.replace(/[\\/][^\\/]+$/, "") ??
                    p.runs[0]?.dir.replace(/[\\/][^\\/]+$/, "") ??
                    "",
                  what: p.name,
                })
              }
              styles={styles}
              theme={theme}
            />
          </View>

          {p.judgements.map((j) => (
            <View key={j.dir} style={styles.row}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Open ${p.name} ${j.id}`}
                onPress={() => setViewing(j.dir)}
                style={styles.row}
              >
                <Text style={styles.body1}>{j.id}</Text>
                <Pill label={j.status || j.outcome} styles={styles} theme={theme} />
                <Text style={styles.muted}>
                  {j.rounds} round{j.rounds === 1 ? "" : "s"} · {ago(j.modifiedAt, now)}
                </Text>
              </Pressable>
              <DeleteButton
                what={`${p.name} ${j.id}`}
                busy={remove.isPending}
                onConfirm={() => remove.mutate({ dir: j.dir, what: `${p.name} ${j.id}` })}
                styles={styles}
                theme={theme}
              />
            </View>
          ))}

          {p.runs.map((r) => (
            <View key={r.dir} style={styles.row}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Open ${p.name} ${r.id}`}
                onPress={() => setViewing(r.dir)}
                style={styles.row}
              >
                <Text style={styles.body1}>{r.id}</Text>
                <Pill label={r.outcome} styles={styles} theme={theme} />
                <Text style={styles.muted}>
                  {r.tasks} task{r.tasks === 1 ? "" : "s"} · {ago(r.modifiedAt, now)}
                </Text>
              </Pressable>
              <DeleteButton
                what={`${p.name} ${r.id}`}
                busy={remove.isPending}
                onConfirm={() => remove.mutate({ dir: r.dir, what: `${p.name} ${r.id}` })}
                styles={styles}
                theme={theme}
              />
            </View>
          ))}
        </View>
      ))}
    </View>
  );
}

// ---------------------------------------------------------------- settings

type Option = { id: string; label: string; description?: string };

/** One labelled choice. Collapsed to its current value until tapped, because a model list runs to a
 *  dozen entries and four of these stacked would otherwise fill the panel. */
function Picker({
  label,
  value,
  options,
  onPick,
  styles,
  theme,
  emptyNote,
}: {
  label: string;
  value: string;
  options: Option[];
  onPick: (id: string) => void;
  styles: Styles;
  theme: PluginTheme;
  emptyNote?: string;
}) {
  const [open, setOpen] = useState(false);
  const current = options.find((o) => o.id === value);
  // A value the provider no longer offers is shown rather than silently blanked: it is what the file
  // actually says, and a run would use it.
  const shown = current?.label ?? (value ? `${value} — not offered by this provider` : "not set");
  const unknown = Boolean(value) && !current;

  return (
    <View style={{ gap: 4 }}>
      <Text style={styles.muted}>{label}</Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${label}: ${shown}. Tap to change.`}
        onPress={() => setOpen((v) => !v)}
        style={[styles.ghost, unknown ? { borderColor: theme.colors.statusDanger } : null]}
      >
        <Text style={unknown ? styles.danger : styles.body1}>{shown}</Text>
      </Pressable>
      {open ? (
        options.length === 0 ? (
          <Text style={styles.muted}>{emptyNote ?? "No options offered."}</Text>
        ) : (
          <View style={styles.row}>
            {options.map((o) => (
              <Pressable
                key={o.id}
                accessibilityRole="button"
                accessibilityLabel={o.label}
                onPress={() => {
                  onPick(o.id);
                  setOpen(false);
                }}
                style={[styles.ghost, o.id === value ? { borderColor: theme.colors.accent } : null]}
              >
                <Text style={styles.ghostText}>{o.label}</Text>
              </Pressable>
            ))}
          </View>
        )
      ) : null}
    </View>
  );
}

type StatusTone = "good" | "bad";

/**
 * Why a provider is not ready, as a sentence.
 *
 * The status values are the protocol's own words and do not all fit the same frame — `loading` and
 * `unavailable` read as adjectives, `error` is a noun and cannot follow "is".
 */
function notReadyReason(label: string, status: string, detail: string | null): string {
  const tail = detail ? ` — ${detail}` : "";
  if (status === "error") return `${label} reported an error${tail}`;
  if (status === "loading") return `${label} is still starting${tail}`;
  if (status === "unavailable") return `${label} is unavailable on this machine${tail}`;
  return `${label} is not ready (${status})${tail}`;
}

function StatusPill({
  label,
  tone,
  theme,
}: {
  label: string;
  tone: StatusTone;
  theme: PluginTheme;
}) {
  return (
    <View
      style={{
        paddingVertical: 3,
        paddingHorizontal: 10,
        borderRadius: 999,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: tone === "good" ? theme.colors.statusSuccess : theme.colors.statusDanger,
      }}
    >
      <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
        {label}
      </Text>
    </View>
  );
}

type Draft = { provider: string; model: string; thinking: string; mode: string; fast: boolean };
type ProviderInfo = {
  id: string;
  label: string;
  status: string;
  error: string | null;
  defaultModeId: string | null;
  modes: Option[];
  models: (Option & {
    thinking: Option[];
    defaultThinkingId: string | null;
    isDefault?: boolean;
  })[];
};

type FastCapability = {
  provider: string;
  model: string;
  status: "supported" | "unsupported" | "unknown";
  reason: string;
};

type FastControlState = {
  disabled: boolean;
  danger: boolean;
  repair: boolean;
  message: string | null;
  saveDisabled: boolean;
};

const FAST_UNSUPPORTED_WARNING =
  "Fast is on in this file, but the selected model does not offer it. The runner will refuse to launch this slot. Press Turn Fast off and Save, or choose a model that offers Fast.";

/** Purely derives the six Fast control states from the saved/draft value and capability result. */
export function fastControlState(
  fast: boolean,
  capability?: FastCapability | null,
): FastControlState {
  const status = capability?.status ?? "unknown";
  if (status === "supported") {
    return { disabled: false, danger: false, repair: false, message: null, saveDisabled: false };
  }
  if (status === "unsupported") {
    return {
      disabled: true,
      danger: fast,
      repair: fast,
      message: fast ? FAST_UNSUPPORTED_WARNING : "This model does not offer Fast.",
      saveDisabled: fast,
    };
  }
  return {
    disabled: true,
    danger: false,
    repair: fast,
    message: fast
      ? "Fast is on in this file. Availability could not be checked, so it was left as saved."
      : "Fast availability could not be checked, so it stays off.",
    saveDisabled: false,
  };
}

function SlotCard({
  slot,
  providers,
  styles,
  theme,
  onSaved,
}: {
  slot: { key: string; label: string; note: string; file: string } & Draft;
  providers: ProviderInfo[];
  styles: Styles;
  theme: PluginTheme;
  onSaved: () => void;
}) {
  const write = useRpc(writeSettings);
  const readCapability = useRpc(readProviderCapabilities);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const cur: Draft = draft ?? slot;

  const provider = providers.find((p) => p.id === cur.provider);
  const model = provider?.models.find((m) => m.id === cur.model);
  const capabilityQuery = useQuery({
    queryKey: ["provider-capability", cur.provider, cur.model],
    queryFn: async () => {
      const result = await readCapability({
        pairs: [{ provider: cur.provider, model: cur.model }],
      });
      return (
        result.capabilities[0] ?? {
          provider: cur.provider,
          model: cur.model,
          status: "unknown" as const,
          reason: "Fast availability could not be checked.",
        }
      );
    },
    enabled: Boolean(cur.provider && cur.model),
    staleTime: 300_000,
  });
  const fastState = fastControlState(cur.fast, capabilityQuery.data);
  const dirty =
    draft !== null &&
    (draft.provider !== slot.provider ||
      draft.model !== slot.model ||
      draft.thinking !== slot.thinking ||
      draft.mode !== slot.mode ||
      draft.fast !== slot.fast);

  const save = useMutation({
    mutationFn: () => write({ key: slot.key as any, ...cur }),
    onSuccess: (res) => {
      // Success needs no words: the badge flips to Applied. Only a failure has something to say.
      setNote(res.ok ? null : (res.error ?? "failed"));
      if (res.ok) {
        setDraft(null);
        onSaved();
      }
    },
    onError: (e) => setNote(String(e)),
  });

  // Switching provider carries nothing across. Model ids, reasoning levels and mode ids all belong
  // to one provider, and keeping the old ones is exactly the mistake that put Claude's `acceptEdits`
  // on a Codex agent and voided a cross-review.
  const pickProvider = (id: string) => {
    const p = providers.find((x) => x.id === id);
    const m = p?.models.find((x) => x.isDefault) ?? p?.models[0];
    setDraft({
      provider: id,
      model: m?.id ?? "",
      thinking: m?.defaultThinkingId ?? "",
      mode: p?.defaultModeId ?? "",
      fast: false,
    });
  };

  const pickModel = (id: string) => {
    const m = provider?.models.find((x) => x.id === id);
    setDraft({ ...cur, model: id, thinking: m?.defaultThinkingId ?? "" });
  };

  return (
    <View style={styles.card}>
      <View style={styles.row}>
        <Text style={styles.h2}>{slot.label}</Text>
        {/* Both badges are always shown. A state that only appears when something is wrong leaves
            "nothing here" meaning either "fine" or "not checked yet", which are not the same. */}
        <StatusPill
          label={dirty ? "Not Applied" : "Applied"}
          tone={dirty ? "bad" : "good"}
          theme={theme}
        />
        {/* `ready` is the provider's own word for working — the CLI prints it as "available", and
            comparing against that display string kept this badge lit on a healthy provider. */}
        <StatusPill
          label={provider?.status === "ready" ? "Ready" : "Not Ready"}
          tone={provider?.status === "ready" ? "good" : "bad"}
          theme={theme}
        />
        {note ? <Text style={styles.danger}>{note}</Text> : null}
      </View>
      {/* The badge says whether it is usable; this says why not, because "Not Ready" on its own
          cannot be acted on — `loading` resolves by waiting, `error` does not. */}
      {provider && provider.status !== "ready" ? (
        <Text style={styles.danger}>
          {notReadyReason(provider.label, provider.status, provider.error)}
        </Text>
      ) : null}
      <Text style={styles.muted}>{slot.note}</Text>

      <Picker
        label="Provider"
        value={cur.provider}
        options={providers.map((p) => ({ id: p.id, label: p.label }))}
        onPick={pickProvider}
        styles={styles}
        theme={theme}
      />
      <Picker
        label="Model"
        value={cur.model}
        options={provider?.models ?? []}
        onPick={pickModel}
        styles={styles}
        theme={theme}
        emptyNote={provider?.error ?? "Pick a provider first."}
      />
      <Picker
        label="Reasoning"
        value={cur.thinking}
        options={model?.thinking ?? []}
        onPick={(id) => setDraft({ ...cur, thinking: id })}
        styles={styles}
        theme={theme}
        emptyNote="This model takes no reasoning setting."
      />
      <Picker
        label="Permission mode"
        value={cur.mode}
        options={provider?.modes ?? []}
        onPick={(id) => setDraft({ ...cur, mode: id })}
        styles={styles}
        theme={theme}
        emptyNote={provider?.error ?? "Pick a provider first."}
      />

      <View style={{ gap: 4 }}>
        <Text style={styles.muted}>Fast mode</Text>
        <View style={styles.row}>
          <Pressable
            accessibilityRole="switch"
            accessibilityLabel={`Fast: ${cur.fast ? "on" : "off"}${fastState.message ? `. ${fastState.message}` : ""}`}
            accessibilityState={{ checked: cur.fast, disabled: fastState.disabled }}
            disabled={fastState.disabled}
            onPress={() => setDraft({ ...cur, fast: !cur.fast })}
            style={[
              styles.ghost,
              {
                borderColor: fastState.danger
                  ? theme.colors.statusDanger
                  : fastState.disabled
                    ? theme.colors.foregroundMuted
                    : theme.colors.accent,
              },
              fastState.disabled && !fastState.danger ? { opacity: 0.55 } : null,
            ]}
          >
            <Text style={fastState.danger ? styles.danger : styles.body1}>
              {cur.fast ? "Fast on" : "Fast off"}
            </Text>
          </Pressable>
          {fastState.message ? (
            <Text style={fastState.danger ? styles.danger : styles.muted}>{fastState.message}</Text>
          ) : null}
        </View>
      </View>

      <View style={styles.row}>
        {fastState.repair ? (
          <Button
            label="Turn Fast off"
            ghost
            onPress={() => setDraft({ ...cur, fast: false })}
            styles={styles}
          />
        ) : null}
        <Button
          label="Save"
          busy={save.isPending}
          disabled={fastState.saveDisabled}
          onPress={() => save.mutate()}
          styles={styles}
        />
        {dirty ? (
          <Button label="Revert" ghost onPress={() => setDraft(null)} styles={styles} />
        ) : null}
        <Text style={styles.muted}>{slot.file}.json</Text>
      </View>
    </View>
  );
}

/**
 * The committee's round cap.
 *
 * A top-level key in seats.json rather than a seat, so it gets a card of its own beside the slot
 * cards instead of a slot: the seat runner refuses a round above it by name, and the loop driver's
 * default judgement deadline is 55 minutes per round of it. The same Applied / Not Applied
 * badge as a slot card, because the file is the truth and the badge says whether it matches.
 */
function RoundCapCard({
  value,
  styles,
  theme,
  onSaved,
}: {
  value: number;
  styles: Styles;
  theme: PluginTheme;
  onSaved: () => void;
}) {
  const write = useRpc(writeMaxRounds);
  const [draft, setDraft] = useState<number | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const cur = draft ?? value;
  const dirty = draft !== null && draft !== value;

  const save = useMutation({
    mutationFn: () => write({ maxRounds: cur }),
    onSuccess: (res) => {
      setNote(res.ok ? null : (res.error ?? "failed"));
      if (res.ok) {
        setDraft(null);
        onSaved();
      }
    },
    onError: (e) => setNote(String(e)),
  });

  const options = Array.from({ length: MAX_ROUNDS - MIN_ROUNDS + 1 }, (_, i) => MIN_ROUNDS + i);

  return (
    <View style={styles.card}>
      <View style={styles.row}>
        <Text style={styles.h2}>Round cap</Text>
        <StatusPill
          label={dirty ? "Not Applied" : "Applied"}
          tone={dirty ? "bad" : "good"}
          theme={theme}
        />
        {note ? <Text style={styles.danger}>{note}</Text> : null}
      </View>
      <Text style={styles.muted}>
        The most rounds one judgement may run. The runner refuses a round above it; the Arbiter may
        end earlier once the seats agree. Frozen per judgement at its first round, so a change
        applies to the next judgement. The loop's default judgement deadline is 55 minutes per round
        of this cap.
      </Text>
      <View style={styles.row}>
        {options.map((n) => (
          <Pressable
            key={n}
            accessibilityRole="button"
            accessibilityLabel={`Cap at ${n} rounds`}
            onPress={() => setDraft(n)}
            style={[styles.tab, cur === n ? styles.tabOn : styles.ghost]}
          >
            <Text style={cur === n ? styles.tabTextOn : styles.ghostText}>{n}</Text>
          </Pressable>
        ))}
      </View>
      <View style={styles.row}>
        <Button label="Save" busy={save.isPending} onPress={() => save.mutate()} styles={styles} />
        {dirty ? (
          <Button label="Revert" ghost onPress={() => setDraft(null)} styles={styles} />
        ) : null}
        <Text style={styles.muted}>seats.json</Text>
      </View>
    </View>
  );
}

type WorkflowSkills = { grillMe: boolean; ponytail: boolean; iHaveAdhd: boolean };
type Workflow = "committee" | "orchestration" | "loop";

function WorkflowSkillsCard({
  workflow,
  value,
  styles,
  theme,
  onSaved,
  onDirtyChange,
}: {
  workflow: Workflow;
  value: WorkflowSkills;
  styles: Styles;
  theme: PluginTheme;
  onSaved: () => void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const write = useRpc(writeWorkflowSkills);
  const [draft, setDraft] = useState<WorkflowSkills | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const cur = draft ?? value;
  const keys: (keyof WorkflowSkills)[] =
    workflow === "committee"
      ? ["grillMe", "iHaveAdhd"]
      : workflow === "orchestration"
        ? ["ponytail", "iHaveAdhd"]
        : ["grillMe", "ponytail", "iHaveAdhd"];
  const dirty = draft !== null && keys.some((key) => cur[key] !== value[key]);
  const save = useMutation({
    mutationFn: () => write({ workflow, ...cur }),
    onSuccess: (res) => {
      setNote(res.ok ? null : (res.error ?? "failed"));
      if (res.ok) {
        setDraft(null);
        onDirtyChange?.(false);
        onSaved();
      }
    },
    onError: (e) => setNote(String(e)),
  });
  const description =
    workflow === "committee"
      ? "Grill-me asks questions before D1 only. i-have-adhd shapes the Arbiter's replies to you; C1 and C2 keep identical blind inputs."
      : workflow === "orchestration"
        ? "i-have-adhd shapes the Orchestrator's replies to you. Ponytail guides Implementers' code only. Grill-me belongs to the Committee Arbiter."
        : "Grill-me opens an attended first Committee Arbiter; after you confirm its interview, the chain continues without questions. i-have-adhd applies to Arbiter and Orchestrator; Ponytail only to Implementers.";
  const skillLabel = (key: keyof WorkflowSkills) =>
    key === "grillMe" ? "Grill-me" : key === "ponytail" ? "Ponytail" : "i-have-adhd";
  return (
    <View style={styles.card}>
      <View style={styles.row}>
        <Text style={styles.h2}>
          {workflow === "loop" ? "Arbiter Loop skills" : "Optional skills"}
        </Text>
        <StatusPill
          label={dirty ? "Not Applied" : "Applied"}
          tone={dirty ? "bad" : "good"}
          theme={theme}
        />
        {note ? <Text style={styles.danger}>{note}</Text> : null}
      </View>
      <Text style={styles.muted}>{description}</Text>
      {keys.map((key) => (
        <View key={key} style={styles.row}>
          <Pressable
            accessibilityRole="switch"
            accessibilityLabel={`${skillLabel(key)}: ${cur[key] ? "on" : "off"}`}
            accessibilityState={{ checked: cur[key] }}
            onPress={() => {
              const next = { ...cur, [key]: !cur[key] };
              setDraft(next);
              onDirtyChange?.(keys.some((skill) => next[skill] !== value[skill]));
            }}
            style={[
              styles.ghost,
              { borderColor: cur[key] ? theme.colors.accent : theme.colors.foregroundMuted },
            ]}
          >
            <Text style={styles.body1}>
              {skillLabel(key)}: {cur[key] ? "on" : "off"}
            </Text>
          </Pressable>
        </View>
      ))}
      <Text style={styles.muted}>
        Ask{" "}
        {workflow === "committee"
          ? "the Arbiter"
          : workflow === "orchestration"
            ? "the Orchestrator"
            : "the Arbiter or Orchestrator"}{" "}
        in chat for ponytail-review, ponytail-audit, ponytail-debt, ponytail-gain, or ponytail-help.
        {workflow === "committee"
          ? ""
          : " The Ponytail switch applies only the base coding skill to Implementers."}
      </Text>
      <Text style={styles.muted}>
        Requires the corresponding skill to be installed on this host.
      </Text>
      <View style={styles.row}>
        <Button label="Save" busy={save.isPending} onPress={() => save.mutate()} styles={styles} />
        {dirty ? (
          <Button
            label="Revert"
            ghost
            onPress={() => {
              setDraft(null);
              onDirtyChange?.(false);
            }}
            styles={styles}
          />
        ) : null}
        <Text style={styles.muted}>loop.json</Text>
      </View>
    </View>
  );
}

function Settings({
  group,
  title,
  intro,
  styles,
  theme,
}: {
  group: "committee" | "orchestration";
  title: string;
  intro: string;
  styles: Styles;
  theme: PluginTheme;
}) {
  const read = useRpc(readSettings);
  const options = useRpc(readProviderOptions);
  const qc = useQueryClient();

  const settings = useQuery({ queryKey: ["settings"], queryFn: () => read({}) });
  // Recheck when a settings tab opens so Paseo profile changes are not hidden by a cached model
  // list. One result is still shared by every slot on that tab.
  const cat = useQuery({
    queryKey: ["provider-options"],
    queryFn: () => options({}),
    staleTime: 300_000,
    refetchOnMount: "always",
  });

  const slots = (settings.data?.slots ?? []).filter((s) => s.group === group);
  const providers = (cat.data?.providers ?? []) as ProviderInfo[];

  return (
    <View style={{ gap: 12 }}>
      <Text style={styles.h1}>{title}</Text>
      <Text style={styles.muted}>{intro}</Text>

      {settings.isPending || cat.isPending ? (
        <ActivityIndicator color={theme.colors.foregroundMuted} />
      ) : null}
      {settings.error ? <Text style={styles.danger}>{String(settings.error)}</Text> : null}
      {cat.error ? <Text style={styles.danger}>{String(cat.error)}</Text> : null}
      {settings.data?.error ? <Text style={styles.danger}>{settings.data.error}</Text> : null}

      {settings.data ? (
        <WorkflowSkillsCard
          workflow={group}
          value={settings.data.workflowSkills[group]}
          styles={styles}
          theme={theme}
          onSaved={() => qc.invalidateQueries({ queryKey: ["settings"] })}
        />
      ) : null}

      {slots.map((s) => (
        <SlotCard
          key={s.key}
          slot={s}
          providers={providers}
          styles={styles}
          theme={theme}
          onSaved={() => qc.invalidateQueries({ queryKey: ["settings"] })}
        />
      ))}

      {group === "committee" && settings.data ? (
        <RoundCapCard
          value={settings.data.maxRounds}
          styles={styles}
          theme={theme}
          onSaved={() => qc.invalidateQueries({ queryKey: ["settings"] })}
        />
      ) : null}

      <Text style={styles.muted}>
        Saved into {settings.data?.home ?? "~/.committee"}. A change applies to the next agent that
        starts, not to one already running.
      </Text>
    </View>
  );
}
// ---------------------------------------------------------------- directory picker

/**
 * Walks the daemon machine's folders one level at a time.
 *
 * Not the operating system's own folder dialog: that would open a window on whichever machine runs
 * the daemon, which is only the right machine by coincidence — a chain started from a phone would
 * pop a dialog on a desktop with nobody in front of it. This browses where the chain will actually
 * run, and works the same from every client.
 */
function DirectoryPicker({
  value,
  onPick,
  onClose,
  styles,
  theme,
}: {
  value: string;
  onPick: (dir: string) => void;
  onClose: () => void;
  styles: Styles;
  theme: PluginTheme;
}) {
  const list = useRpc(listDirectories);
  const [at, setAt] = useState<string | undefined>(value.trim() || undefined);
  const here = useQuery({ queryKey: ["dirs", at ?? "~"], queryFn: () => list({ path: at }) });
  const d = here.data;

  return (
    <View style={[styles.card, { gap: 8 }]}>
      <View style={styles.row}>
        <Text style={styles.h2}>Pick a folder</Text>
        <Button label="Close" ghost onPress={onClose} styles={styles} />
      </View>

      <Text style={styles.muted} numberOfLines={2}>
        {d?.path ?? "…"}
      </Text>
      {d?.error ? <Text style={styles.danger}>{d.error}</Text> : null}

      <View style={styles.row}>
        {d?.parent ? (
          <Button label="↑ Up" ghost onPress={() => setAt(d.parent as string)} styles={styles} />
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Use ${d?.path ?? "this folder"}`}
          onPress={() => d && onPick(d.path)}
          style={styles.button}
        >
          <Text style={styles.buttonText}>
            {d?.isRepo ? "Use this repository" : "Use this folder"}
          </Text>
        </Pressable>
        {d && !d.isRepo ? <Text style={styles.muted}>No .git here.</Text> : null}
      </View>

      {here.isPending ? <ActivityIndicator color={theme.colors.foregroundMuted} /> : null}
      <View style={styles.row}>
        {(d?.entries ?? []).map((e) => (
          <Pressable
            key={e.path}
            accessibilityRole="button"
            accessibilityLabel={`Open ${e.name}${e.isRepo ? ", a git repository" : ""}`}
            onPress={() => setAt(e.path)}
            style={[styles.ghost, e.isRepo ? { borderColor: theme.colors.accent } : null]}
          >
            <Text style={styles.ghostText}>
              {e.name}
              {e.isRepo ? " ●" : ""}
            </Text>
          </Pressable>
        ))}
        {d && d.entries.length === 0 && !d.error ? (
          <Text style={styles.muted}>No folders here.</Text>
        ) : null}
      </View>
    </View>
  );
}

// ---------------------------------------------------------------- start

function Start({
  styles,
  theme,
  onStarted,
}: {
  styles: Styles;
  theme: PluginTheme;
  onStarted: () => void;
}) {
  const start = useRpc(startLoop);
  const read = useRpc(readSettings);
  const qc = useQueryClient();
  const settings = useQuery({ queryKey: ["settings"], queryFn: () => read({}) });
  const [problem, setProblem] = useState("");
  const [repo, setRepo] = useState("");
  const [project, setProject] = useState("");
  const [maxJudgements, setMaxJudgements] = useState(2);
  const [skillsDirty, setSkillsDirty] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [logPath, setLogPath] = useState<string | null>(null);

  const run = useMutation({
    mutationFn: () => start({ problem, repo, project, maxJudgements }),
    onSuccess: (res) => {
      setResult(
        res.ok
          ? res.preflight
            ? `Grill-me started in a new Paseo agent (${res.agentId}). Open it and answer the opening questions; the chain starts after you confirm the interview is complete.`
            : `started — watch it in Chains under "${res.project}"`
          : (res.error ?? "failed"),
      );
      setLogPath(res.ok && !res.preflight ? res.logPath : null);
      if (res.ok) {
        setProblem("");
        if (!res.preflight) onStarted();
      }
    },
    onError: (e) => setResult(String(e)),
  });

  const ready = Boolean(
    problem.trim().length >= 20 &&
    repo.trim() &&
    project.trim() &&
    settings.data &&
    !settings.data.error &&
    !settings.isFetching &&
    !skillsDirty,
  );
  const opening = Boolean(
    settings.data?.workflowSkills.loop.grillMe || settings.data?.workflowSkills.committee.grillMe,
  );
  const inheritedGrill = opening && !settings.data?.workflowSkills.loop.grillMe;
  const inheritedAdhd =
    !settings.data?.workflowSkills.loop.iHaveAdhd &&
    (settings.data?.workflowSkills.committee.iHaveAdhd ||
      settings.data?.workflowSkills.orchestration.iHaveAdhd);
  const inheritedPonytail =
    !settings.data?.workflowSkills.loop.ponytail &&
    settings.data?.workflowSkills.orchestration.ponytail;

  return (
    <View style={{ gap: 12 }}>
      <Text style={styles.h1}>Start a chain</Text>
      <Text style={styles.muted}>
        The committee judges the problem, orchestration implements the verdict, and an escalation
        sends the work back to the committee when a question turns out to be a decision. Nothing
        waits for you.
      </Text>

      {settings.isPending ? <ActivityIndicator color={theme.colors.foregroundMuted} /> : null}
      {settings.error ? <Text style={styles.danger}>{String(settings.error)}</Text> : null}
      {settings.data?.error ? <Text style={styles.danger}>{settings.data.error}</Text> : null}
      {settings.data ? (
        <WorkflowSkillsCard
          workflow="loop"
          value={settings.data.workflowSkills.loop}
          styles={styles}
          theme={theme}
          onSaved={() => qc.invalidateQueries({ queryKey: ["settings"] })}
          onDirtyChange={setSkillsDirty}
        />
      ) : null}
      {inheritedGrill ? (
        <Text style={styles.muted}>
          Grill-me is on in Committee settings, so the opening Arbiter interviews you once.
        </Text>
      ) : null}
      {inheritedAdhd ? (
        <Text style={styles.muted}>
          i-have-adhd is on in a stage setting, so this chain applies it to that stage's Arbiter or
          Orchestrator.
        </Text>
      ) : null}
      {inheritedPonytail ? (
        <Text style={styles.muted}>
          Ponytail is on in Orchestration settings, so this chain applies it to Implementers.
        </Text>
      ) : null}

      <View style={styles.card}>
        <Text style={styles.h2}>Problem</Text>
        <Text style={styles.muted}>
          Prose, for a colleague who has not seen the code: what is wrong, what you want, what you
          already know. It becomes the Arbiter's input.
        </Text>
        <TextInput
          accessibilityLabel="Problem statement"
          multiline
          value={problem}
          onChangeText={setProblem}
          placeholder="`slugify()` keeps punctuation, so titles produce unusable URL segments…"
          placeholderTextColor={theme.colors.foregroundMuted}
          style={[styles.input, { minHeight: 160 }]}
        />
      </View>

      <View style={styles.card}>
        <View style={styles.row}>
          <Text style={styles.h2}>Repository</Text>
          <Button
            label={browsing ? "Hide browser" : "Browse…"}
            ghost
            onPress={() => setBrowsing((v) => !v)}
            styles={styles}
          />
        </View>
        <TextInput
          accessibilityLabel="Repository path"
          value={repo}
          onChangeText={setRepo}
          placeholder="C:\\path\\to\\repo"
          placeholderTextColor={theme.colors.foregroundMuted}
          style={styles.input}
          autoCapitalize="none"
          autoCorrect={false}
        />
        {browsing ? (
          <DirectoryPicker
            value={repo}
            onPick={(dir) => {
              setRepo(dir);
              setBrowsing(false);
            }}
            onClose={() => setBrowsing(false)}
            styles={styles}
            theme={theme}
          />
        ) : null}
        <Text style={styles.h2}>Project name</Text>
        <Text style={styles.muted}>
          Names the judgement and run directories. Reused across chains.
        </Text>
        <TextInput
          accessibilityLabel="Project name"
          value={project}
          onChangeText={setProject}
          placeholder="MyProject"
          placeholderTextColor={theme.colors.foregroundMuted}
          style={styles.input}
          autoCapitalize="none"
          autoCorrect={false}
        />
        <Text style={styles.h2}>Judgement cap</Text>
        <Text style={styles.muted}>
          How many times the committee may be opened before the chain stops. Escalation is rare, so
          most chains use one.
        </Text>
        <View style={styles.row}>
          {[1, 2, 3].map((n) => (
            <Pressable
              key={n}
              accessibilityRole="button"
              accessibilityLabel={`Cap at ${n} judgement${n === 1 ? "" : "s"}`}
              onPress={() => setMaxJudgements(n)}
              style={[styles.tab, maxJudgements === n ? styles.tabOn : styles.ghost]}
            >
              <Text style={maxJudgements === n ? styles.tabTextOn : styles.ghostText}>{n}</Text>
            </Pressable>
          ))}
        </View>
      </View>

      <View style={styles.row}>
        <Button
          label={opening ? "Start with Grill-me" : "Start chain"}
          busy={run.isPending}
          onPress={() =>
            ready
              ? run.mutate()
              : setResult(
                  skillsDirty
                    ? "Save the skill switches before starting."
                    : "Fill in the problem, repository, and project, then wait for settings to load.",
                )
          }
          styles={styles}
        />
        {result ? (
          <Text
            style={
              result.startsWith("started") || result.startsWith("Grill-me started")
                ? styles.muted
                : styles.danger
            }
          >
            {result}
          </Text>
        ) : null}
      </View>
      <Text style={styles.muted}>
        Grill-me, when enabled, asks all questions in its opening agent before the first Committee
        judgement. After you confirm, the chain runs unattended. Otherwise a chain starts now and
        keeps running even if you close this panel.
        {logPath ? ` If nothing appears in Chains, the runner's output is in ${logPath}.` : ""}
      </Text>
    </View>
  );
}

// ---------------------------------------------------------------- surface

export function MainSurface({ theme, layout }: PluginSurfaceProps) {
  const styles = useStyles(theme, layout);
  const [tab, setTab] = useState<Tab>("chains");

  const tabs: { id: Tab; label: string }[] = [
    { id: "chains", label: "Chains" },
    { id: "committee", label: "Committee" },
    { id: "orchestration", label: "Orchestration" },
    { id: "start", label: "Start" },
  ];

  return (
    <View style={styles.screen}>
      <View style={styles.tabs}>
        {tabs.map((t) => (
          <Pressable
            key={t.id}
            accessibilityRole="button"
            accessibilityLabel={t.label}
            onPress={() => setTab(t.id)}
            style={[styles.tab, tab === t.id ? styles.tabOn : styles.tabOff]}
          >
            <Text style={tab === t.id ? styles.tabTextOn : styles.tabTextOff}>{t.label}</Text>
          </Pressable>
        ))}
      </View>
      <ScrollView contentContainerStyle={styles.body}>
        {tab === "chains" ? <Chains styles={styles} theme={theme} /> : null}
        {tab === "committee" ? (
          <Settings
            group="committee"
            title="Committee"
            intro="Who judges. The two seats are the members; the Arbiter runs the judgement and is not one of them — its model lives in a different file precisely so that reading its own configuration can never reveal the seats."
            styles={styles}
            theme={theme}
          />
        ) : null}
        {tab === "orchestration" ? (
          <Settings
            group="orchestration"
            title="Orchestration"
            intro="Who builds. The Finder reads, the Implementer writes in its own worktree, and two fresh Reviewer sessions check the result. Cross-review may use the same provider and model."
            styles={styles}
            theme={theme}
          />
        ) : null}
        {tab === "start" ? (
          <Start styles={styles} theme={theme} onStarted={() => setTab("chains")} />
        ) : null}
      </ScrollView>
    </View>
  );
}
