import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import React, { useMemo, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import {
  EFFORTS,
  FAMILIES,
  MERGE_METHODS,
  PR_LANGUAGES,
  readSettings,
  writeSettings,
  type Change,
  type ModelEntry,
  type SettingsView,
} from "../shared/rpc";

type Tab = "committee" | "orchestration" | "loop" | "models";
type Layout = PluginSurfaceProps["layout"];
type Option = { id: string; label: string };

// Colors come from Paseo's theme: unstyled text renders black and disappears in a dark theme, so no
// Text goes without an explicit colour.
function useStyles(theme: PluginTheme, layout: Layout) {
  const pad = layout.compact ? 12 : 20;
  return useMemo(
    () => ({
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
type Kit = { styles: Styles; theme: PluginTheme };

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

function StatusPill({ dirty, theme }: { dirty: boolean; theme: PluginTheme }) {
  return (
    <View
      style={{
        paddingVertical: 3,
        paddingHorizontal: 10,
        borderRadius: 999,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: dirty ? theme.colors.statusDanger : theme.colors.statusSuccess,
      }}
    >
      <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
        {dirty ? "Not Applied" : "Applied"}
      </Text>
    </View>
  );
}

/** A row of choices; the current one is highlighted. A value not among them is shown in red. */
function Choices({
  value,
  options,
  onPick,
  styles,
  theme,
}: Kit & { value: string; options: Option[]; onPick: (id: string) => void }) {
  const unknown = Boolean(value) && !options.some((o) => o.id === value);
  return (
    <View style={{ gap: 4 }}>
      <View style={styles.row}>
        {options.map((o) => (
          <Pressable
            key={o.id}
            accessibilityRole="button"
            accessibilityLabel={o.label}
            onPress={() => onPick(o.id)}
            style={[styles.tab, o.id === value ? styles.tabOn : styles.ghost]}
          >
            <Text style={o.id === value ? styles.tabTextOn : styles.ghostText}>{o.label}</Text>
          </Pressable>
        ))}
      </View>
      {unknown ? <Text style={styles.danger}>Now set to {value}, which is not one of these.</Text> : null}
      {!value ? <Text style={styles.danger}>Not set.</Text> : null}
    </View>
  );
}

function useSettingsQuery() {
  const read = useRpc(readSettings);
  return useQuery({ queryKey: ["committee.settings"], queryFn: () => read({}) });
}

function useChange() {
  const write = useRpc(writeSettings);
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (change: Change | Change[]) =>
      write({ changes: Array.isArray(change) ? change : [change] }),
    onSuccess: (res) => {
      if (res.ok) qc.invalidateQueries({ queryKey: ["committee.settings"] });
    },
  });
}

/**
 * One setting: a draft the user edits, then Save writes it to config.json. The server refuses a
 * save that would break a runner rule, and the reason shows on the card.
 */
function SettingCard<T>({
  title,
  help,
  path,
  value,
  toChanges,
  styles,
  theme,
  children,
}: Kit & {
  title: string;
  help: string;
  /** Where the value goes; or give toChanges for a card that saves several places at once. */
  path?: string;
  toChanges?: (v: T) => Change[];
  value: T;
  children: (draft: T, setDraft: (v: T) => void) => React.ReactNode;
}) {
  const change = useChange();
  const [draft, setDraft] = useState<{ v: T } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cur = draft ? draft.v : value;
  const dirty = draft !== null && JSON.stringify(draft.v) !== JSON.stringify(value);

  const save = () =>
    change.mutate(toChanges ? toChanges(cur) : [{ path: path ?? "", value: cur }], {
      onSuccess: (res) => {
        setError(res.ok ? null : (res.error ?? "The save failed"));
        if (res.ok) setDraft(null);
      },
      onError: (e) => setError(String(e)),
    });

  return (
    <View style={styles.card}>
      <View style={styles.row}>
        <Text style={styles.h2}>{title}</Text>
        <StatusPill dirty={dirty} theme={theme} />
      </View>
      <Text style={styles.muted}>{help}</Text>
      {children(cur, (v) => {
        setError(null);
        setDraft({ v });
      })}
      {error ? <Text style={styles.danger}>{error}</Text> : null}
      {dirty ? (
        <View style={styles.row}>
          <Button label="Save" busy={change.isPending} onPress={save} styles={styles} />
          <Button
            label="Revert"
            ghost
            onPress={() => {
              setDraft(null);
              setError(null);
            }}
            styles={styles}
          />
        </View>
      ) : null}
    </View>
  );
}

const familyLabel = (f: string) => (f === "claude" ? "Claude" : f === "codex" ? "Codex" : f);

const capital = (w: string) => (w ? w[0].toUpperCase() + w.slice(1) : w);

// The name a person reads, with its version: "claude-opus-5-5" is Opus 5.5, "gpt-6.2-astra" is
// Astra 6.2, "gpt-6-luna" is Luna 6.0. The config keeps its ids; only the label changes.
function modelName(m: ModelEntry): string {
  const claude = /^claude-([a-z]+)-(\d+)(?:-(\d+))?(?:-\d{8})?$/.exec(m.model);
  if (claude) return `${capital(claude[1])} ${claude[2]}.${claude[3] ?? "0"}`;
  const gpt = /^gpt-(\d+)(?:\.(\d+))?-([a-z]+)$/.exec(m.model);
  if (gpt) return `${capital(gpt[3])} ${gpt[1]}.${gpt[2] ?? "0"}`;
  return capital(m.model.replace(/\[.*\]$/, "")) || capital(m.key);
}

export function modelLabel(m: ModelEntry): string {
  return `${modelName(m)}${m.auth === "api" ? " API" : ""}`;
}

function modelOptions(view: SettingsView, family?: string): Option[] {
  return view.models
    .filter((m) => !family || m.family === family)
    .map((m) => ({ id: m.key, label: `${modelLabel(m)} (${familyLabel(m.family)})` }));
}

// The account the picked model runs on, so a role card shows it without a trip to the Models tab.
function AccountLine({ view, model, ...kit }: Kit & { view: SettingsView; model: string }) {
  const m = view.models.find((e) => e.key === model);
  if (!m) return null;
  return (
    <Text style={kit.styles.muted}>
      {`${modelLabel(m)} runs on: ${m.account || "unknown"}`}
    </Text>
  );
}

function RoleCard({
  view,
  title,
  help,
  path,
  value,
  family,
  ...kit
}: Kit & {
  view: SettingsView;
  title: string;
  help: string;
  path: string;
  value: string;
  family?: string;
}) {
  return (
    <SettingCard title={title} help={help} path={path} value={value} {...kit}>
      {(draft, setDraft) => (
        <>
          <Choices value={draft} options={modelOptions(view, family)} onPick={setDraft} {...kit} />
          <AccountLine {...kit} view={view} model={draft} />
        </>
      )}
    </SettingCard>
  );
}

function Toggle({ value, onPick, ...kit }: Kit & { value: boolean; onPick: (v: boolean) => void }) {
  return (
    <Choices
      value={value ? "on" : "off"}
      options={[
        { id: "on", label: "On" },
        { id: "off", label: "Off" },
      ]}
      onPick={(id) => onPick(id === "on")}
      {...kit}
    />
  );
}

const range = (lo: number, hi: number): Option[] =>
  Array.from({ length: hi - lo + 1 }, (_, i) => ({ id: String(lo + i), label: String(lo + i) }));

function NumberCard({
  title,
  help,
  path,
  value,
  lo,
  hi,
  ...kit
}: Kit & { title: string; help: string; path: string; value: number; lo: number; hi: number }) {
  return (
    <SettingCard title={title} help={help} path={path} value={value} {...kit}>
      {(draft, setDraft) => (
        <Choices
          value={String(draft)}
          options={range(lo, hi)}
          onPick={(id) => setDraft(Number(id))}
          {...kit}
        />
      )}
    </SettingCard>
  );
}

function TextCard({
  title,
  help,
  path,
  value,
  placeholder,
  ...kit
}: Kit & { title: string; help: string; path: string; value: string; placeholder: string }) {
  return (
    <SettingCard title={title} help={help} path={path} value={value} {...kit}>
      {(draft, setDraft) => (
        <TextInput
          value={draft}
          onChangeText={setDraft}
          placeholder={placeholder}
          placeholderTextColor={kit.theme.colors.foregroundMuted}
          autoCapitalize="none"
          autoCorrect={false}
          style={kit.styles.input}
        />
      )}
    </SettingCard>
  );
}

function CommitteeTab({ view, ...kit }: Kit & { view: SettingsView }) {
  const c = view.committee;
  return (
    <>
      <Text style={kit.styles.muted}>
        Who judges. The Arbiter is the chat you type /committee in. Each round two fresh members
        take the seats, a checker from the other family checks each seat's new items, and an auditor
        from the other family than the Arbiter checks the verdict.
      </Text>
      <RoleCard {...kit} view={view} title="Seat C1" help="The first member each round." path="seats.c1" value={c.c1} />
      <RoleCard {...kit} view={view} title="Seat C2" help="The second member each round." path="seats.c2" value={c.c2} />
      <RoleCard
        {...kit}
        view={view}
        title="Checker for Claude seats"
        help="Checks the new items of a seat held by a Claude model. Must be a Codex model."
        path="checkers.claude"
        value={c.checkerClaude}
        family="codex"
      />
      <RoleCard
        {...kit}
        view={view}
        title="Checker for Codex seats"
        help="Checks the new items of a seat held by a Codex model. Must be a Claude model."
        path="checkers.codex"
        value={c.checkerCodex}
        family="claude"
      />
      <RoleCard
        {...kit}
        view={view}
        title="Auditor for a Claude Arbiter"
        help="Audits the verdict when the Arbiter is a Claude chat. Must be a Codex model."
        path="auditors.claude"
        value={c.auditorClaude}
        family="codex"
      />
      <RoleCard
        {...kit}
        view={view}
        title="Auditor for a Codex Arbiter"
        help="Audits the verdict when the Arbiter is a Codex chat. Must be a Claude model."
        path="auditors.codex"
        value={c.auditorCodex}
        family="claude"
      />
      <RoleCard
        {...kit}
        view={view}
        title="Tester"
        help="Runs a small test in a throwaway worktree when a verdict needs evidence."
        path="tester"
        value={c.tester}
      />
      <RoleCard
        {...kit}
        view={view}
        title="Writer"
        help="Writes up the result of a research judgement. Needed for research mode; any family."
        path="writer"
        value={c.writer}
      />
      <TextCard
        {...kit}
        title="Humanizer skill"
        help="A skill the Writer uses so the write-up reads like a person wrote it. Leave empty for none."
        path="humanizerSkill"
        value={c.humanizerSkill}
        placeholder="none"
      />
      <SettingCard
        {...kit}
        title="Browser profiles"
        help="The browser profile each seat uses when it browses. The two seats need different profiles."
        value={{ c1: c.browserProfileC1, c2: c.browserProfileC2 }}
        toChanges={(p) => [
          { path: "browserProfiles.c1", value: p.c1 },
          { path: "browserProfiles.c2", value: p.c2 },
        ]}
      >
        {(draft, setDraft) => (
          <>
            {(["c1", "c2"] as const).map((k) => (
              <View key={k} style={{ gap: 4 }}>
                <Text style={kit.styles.muted}>{k === "c1" ? "Seat C1" : "Seat C2"}</Text>
                <TextInput
                  value={draft[k]}
                  onChangeText={(v) => setDraft({ ...draft, [k]: v })}
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={kit.styles.input}
                />
              </View>
            ))}
          </>
        )}
      </SettingCard>
      <NumberCard
        {...kit}
        title="Round cap"
        help="The most rounds one decision judgement may run. The Arbiter may end earlier once the seats agree. Research judgements have no round cap."
        path="maxRounds"
        value={c.maxRounds}
        lo={3}
        hi={10}
      />
      <SettingCard
        {...kit}
        title="Assume growth"
        help="On: members assume the project will grow, so the option that stays open to change wins a tie. Off: the simpler option wins."
        path="assumeGrowth"
        value={c.assumeGrowth}
      >
        {(draft, setDraft) => <Toggle {...kit} value={draft} onPick={setDraft} />}
      </SettingCard>
    </>
  );
}

function OrchestrationTab({ view, ...kit }: Kit & { view: SettingsView }) {
  const o = view.orchestration;
  if (!o.present) {
    return (
      <Text style={kit.styles.danger}>
        config.json has no orchestration section yet. Run the skills installer once to add it.
      </Text>
    );
  }
  return (
    <>
      <Text style={kit.styles.muted}>
        Who builds. The lead is the chat you type /orchestration in. Each task gets an Implementer,
        then Reviewer A fixes until nothing is left, then a fresh Reviewer B must find nothing to
        change. The Merger writes the PR, and the script opens and merges it.
      </Text>
      <SettingCard
        {...kit}
        title="Build team"
        help="The Implementer builds each task in its own worktree. Reviewer A reviews and fixes, and must be from the other family than the Implementer. Reviewer B is a fresh reviewer that must change nothing for the task to pass; with cross-review on, it must be from the other family than Reviewer A. The three save together, so you can swap families in one go."
        value={{ implementer: o.implementer, reviewerA: o.reviewerA, reviewerB: o.reviewerB }}
        toChanges={(t) => [
          { path: "orchestration.implementer", value: t.implementer },
          { path: "orchestration.reviewerA", value: t.reviewerA },
          { path: "orchestration.reviewerB", value: t.reviewerB },
        ]}
      >
        {(draft, setDraft) => (
          <>
            {(["implementer", "reviewerA", "reviewerB"] as const).map((k) => (
              <View key={k} style={{ gap: 4 }}>
                <Text style={kit.styles.muted}>
                  {k === "implementer" ? "Implementer" : k === "reviewerA" ? "Reviewer A" : "Reviewer B"}
                </Text>
                <Choices
                  {...kit}
                  value={draft[k]}
                  options={modelOptions(view)}
                  onPick={(id) => setDraft({ ...draft, [k]: id })}
                />
                <AccountLine {...kit} view={view} model={draft[k]} />
              </View>
            ))}
          </>
        )}
      </SettingCard>
      <RoleCard
        {...kit}
        view={view}
        title="Merger"
        help="Writes each task's PR in the language and style below."
        path="orchestration.merger"
        value={o.merger}
      />
      <RoleCard
        {...kit}
        view={view}
        title="Plan checker for a Claude lead"
        help="Checks the plan before building when the lead is a Claude chat. Must be a Codex model."
        path="orchestration.planCheckers.claude"
        value={o.planCheckerClaude}
        family="codex"
      />
      <RoleCard
        {...kit}
        view={view}
        title="Plan checker for a Codex lead"
        help="Checks the plan before building when the lead is a Codex chat. Must be a Claude model."
        path="orchestration.planCheckers.codex"
        value={o.planCheckerCodex}
        family="claude"
      />
      <SettingCard
        {...kit}
        title="Cross-review"
        help="On: Reviewer B must be from the other family than Reviewer A, and both families must have a clean round. Off: one clean review passes."
        path="orchestration.crossReview"
        value={o.crossReview}
      >
        {(draft, setDraft) => <Toggle {...kit} value={draft} onPick={setDraft} />}
      </SettingCard>
      <NumberCard
        {...kit}
        title="Handoff cap"
        help="How many times a task may pass between the reviewers before it is escalated to you."
        path="orchestration.handoffCap"
        value={o.handoffCap}
        lo={1}
        hi={20}
      />
      <NumberCard
        {...kit}
        title="Parallel tasks"
        help="How many tasks run at once. Tasks that change the same files always run one after another."
        path="orchestration.parallel"
        value={o.parallel}
        lo={1}
        hi={10}
      />
      <TextCard
        {...kit}
        title="Base branch"
        help="Where finished tasks merge, unless the request names another branch."
        path="orchestration.baseBranch"
        value={o.baseBranch}
        placeholder="main"
      />
      <SettingCard
        {...kit}
        title="Merge method"
        help="How each task's PR is merged."
        path="orchestration.mergeMethod"
        value={o.mergeMethod}
      >
        {(draft, setDraft) => (
          <Choices
            {...kit}
            value={draft}
            options={MERGE_METHODS.map((m) => ({ id: m, label: m[0].toUpperCase() + m.slice(1) }))}
            onPick={setDraft}
          />
        )}
      </SettingCard>
      <SettingCard
        {...kit}
        title="PR language"
        help="The language the Merger writes PRs in."
        path="orchestration.prLanguage"
        value={o.prLanguage}
      >
        {(draft, setDraft) => (
          <Choices
            {...kit}
            value={draft}
            options={PR_LANGUAGES.map((l) => ({ id: l, label: l[0].toUpperCase() + l.slice(1) }))}
            onPick={setDraft}
          />
        )}
      </SettingCard>
      <TextCard
        {...kit}
        title="Humanizer"
        help="A skill the Merger uses to make the PR read like a person wrote it. Leave empty for none."
        path="orchestration.humanizer"
        value={o.humanizer}
        placeholder="none"
      />
    </>
  );
}

function LoopTab({ view, ...kit }: Kit & { view: SettingsView }) {
  const l = view.loop;
  if (!l.present) {
    return (
      <Text style={kit.styles.danger}>
        config.json has no loop section yet. Run the skills installer once to add it.
      </Text>
    );
  }
  return (
    <>
      <Text style={kit.styles.muted}>
        The Loop runs a regular Committee judgement, then builds the agreed plan items with
        Orchestration. A new judgement opens only when the Orchestration lead writes down a question
        for the Committee. There are no time limits.
      </Text>
      <RoleCard
        {...kit}
        view={view}
        title="Lead"
        help="Leads each Orchestration run in the Loop: plans the tasks, judges escalations and writes the report. The build team and limits come from the Orchestration tab."
        path="loop.lead"
        value={l.lead}
      />
      <NumberCard
        {...kit}
        title="Judgements per Loop"
        help="The most Committee judgements one Loop may hold. A question from the lead past this goes to you."
        path="loop.maxJudgements"
        value={l.maxJudgements}
        lo={1}
        hi={10}
      />
    </>
  );
}

type ModelDraft = Omit<ModelEntry, "key" | "account">;

function ModelCard({ entry, ...kit }: Kit & { entry: ModelEntry }) {
  const { key, account, ...value } = entry;
  const change = useChange();
  const [error, setError] = useState<string | null>(null);
  const { styles } = kit;
  const remove = () =>
    change.mutate(
      { path: `models.${key}`, value: null },
      {
        onSuccess: (res) => setError(res.ok ? null : (res.error ?? "The removal failed")),
        onError: (e) => setError(String(e)),
      },
    );
  return (
    <View style={{ gap: 6 }}>
      <SettingCard<ModelDraft>
        {...kit}
        title={modelLabel(entry)}
        help={`Signed in as: ${account || "unknown"}. Roles name this model by its short name, "${key}".`}
        path={`models.${key}`}
        value={value}
      >
        {(draft, setDraft) => (
          <>
            <Text style={styles.muted}>Family</Text>
            <Choices
              {...kit}
              value={draft.family}
              options={FAMILIES.map((f) => ({ id: f, label: familyLabel(f) }))}
              onPick={(family) =>
                setDraft({ ...draft, family, fast: family === "claude" ? false : draft.fast })
              }
            />
            <Text style={styles.muted}>Model id</Text>
            <TextInput
              value={draft.model}
              onChangeText={(model) => setDraft({ ...draft, model })}
              autoCapitalize="none"
              autoCorrect={false}
              style={styles.input}
            />
            <Text style={styles.muted}>Reasoning</Text>
            <Choices
              {...kit}
              value={draft.effort || "default"}
              options={[
                { id: "default", label: "Default" },
                ...EFFORTS.map((e) => ({ id: e, label: e })),
              ]}
              onPick={(e) => setDraft({ ...draft, effort: e === "default" ? "" : e })}
            />
            {draft.family === "codex" ? (
              <>
                <Text style={styles.muted}>Fast (priority tier)</Text>
                <Toggle {...kit} value={draft.fast} onPick={(fast) => setDraft({ ...draft, fast })} />
              </>
            ) : (
              <Text style={styles.muted}>Fast is off for Claude models.</Text>
            )}
            <Text style={styles.muted}>Sign-in</Text>
            <Choices
              {...kit}
              value={draft.auth}
              options={[
                { id: "subscription", label: "Subscription" },
                { id: "api", label: "API key" },
              ]}
              onPick={(auth) => setDraft({ ...draft, auth: auth === "api" ? "api" : "subscription" })}
            />
            <Text style={styles.muted}>Config folder (optional, e.g. ~/.claude-school)</Text>
            <TextInput
              value={draft.home}
              onChangeText={(home) => setDraft({ ...draft, home })}
              placeholder="the CLI's own default"
              placeholderTextColor={kit.theme.colors.foregroundMuted}
              autoCapitalize="none"
              autoCorrect={false}
              style={styles.input}
            />
          </>
        )}
      </SettingCard>
      <View style={styles.row}>
        <Button label={`Remove ${key}`} ghost busy={change.isPending} onPress={remove} styles={styles} />
        {error ? <Text style={styles.danger}>{error}</Text> : null}
      </View>
    </View>
  );
}

function AddModel({ view, ...kit }: Kit & { view: SettingsView }) {
  const change = useChange();
  const [name, setName] = useState("");
  const [family, setFamily] = useState("codex");
  const [model, setModel] = useState("");
  const [error, setError] = useState<string | null>(null);
  const { styles } = kit;
  const taken = view.models.some((m) => m.key === name.trim());
  const add = () =>
    change.mutate(
      {
        path: `models.${name.trim()}`,
        value: { family, model: model.trim(), effort: "", fast: false, auth: "subscription", home: "" },
      },
      {
        onSuccess: (res) => {
          setError(res.ok ? null : (res.error ?? "The save failed"));
          if (res.ok) {
            setName("");
            setModel("");
          }
        },
        onError: (e) => setError(String(e)),
      },
    );
  return (
    <View style={styles.card}>
      <Text style={styles.h2}>Add a model</Text>
      <Text style={styles.muted}>Short name</Text>
      <TextInput
        value={name}
        onChangeText={setName}
        placeholder="e.g. sonnet"
        placeholderTextColor={kit.theme.colors.foregroundMuted}
        autoCapitalize="none"
        autoCorrect={false}
        style={styles.input}
      />
      <Text style={styles.muted}>Family</Text>
      <Choices
        {...kit}
        value={family}
        options={FAMILIES.map((f) => ({ id: f, label: familyLabel(f) }))}
        onPick={setFamily}
      />
      <Text style={styles.muted}>Model id</Text>
      <TextInput
        value={model}
        onChangeText={setModel}
        autoCapitalize="none"
        autoCorrect={false}
        style={styles.input}
      />
      {taken ? <Text style={styles.danger}>{name.trim()} already exists.</Text> : null}
      {error ? <Text style={styles.danger}>{error}</Text> : null}
      <View style={styles.row}>
        <Button
          label="Add"
          busy={change.isPending}
          disabled={!name.trim() || !model.trim() || taken}
          onPress={add}
          styles={styles}
        />
      </View>
    </View>
  );
}

function ModelsTab({ view, ...kit }: Kit & { view: SettingsView }) {
  return (
    <>
      <Text style={kit.styles.muted}>
        The models the roles can use. A model in use by a role cannot be removed until that role
        names another one.
      </Text>
      {view.models.map((m) => (
        <ModelCard key={m.key} entry={m} {...kit} />
      ))}
      <AddModel view={view} {...kit} />
    </>
  );
}

export function MainSurface({ theme, layout }: PluginSurfaceProps) {
  const styles = useStyles(theme, layout);
  const [tab, setTab] = useState<Tab>("committee");
  const query = useSettingsQuery();
  const kit = { styles, theme };

  const tabs: { id: Tab; label: string }[] = [
    { id: "committee", label: "Committee" },
    { id: "orchestration", label: "Orchestration" },
    { id: "loop", label: "Loop" },
    { id: "models", label: "Models" },
  ];

  const view = query.data;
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
        {query.isPending ? <ActivityIndicator color={theme.colors.accent} /> : null}
        {query.error ? <Text style={styles.danger}>{String(query.error)}</Text> : null}
        {view ? (
          <>
            <Text style={styles.mono}>{view.file}</Text>
            {view.error ? <Text style={styles.danger}>{view.error}</Text> : null}
            {view.problems.map((p) => (
              <Text key={p} style={styles.danger}>
                {p}
              </Text>
            ))}
            {view.exists && !view.error ? (
              <>
                {tab === "committee" ? <CommitteeTab view={view} {...kit} /> : null}
                {tab === "orchestration" ? <OrchestrationTab view={view} {...kit} /> : null}
                {tab === "loop" ? <LoopTab view={view} {...kit} /> : null}
                {tab === "models" ? <ModelsTab view={view} {...kit} /> : null}
              </>
            ) : null}
          </>
        ) : null}
      </ScrollView>
    </View>
  );
}
