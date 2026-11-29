import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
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
      menu: {
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 8,
        backgroundColor: theme.colors.surface1,
        overflow: "hidden" as const,
        maxWidth: 480,
      },
      menuItem: { paddingVertical: 8, paddingHorizontal: 10 },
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

// Unsaved edits from every card on the page. One Save button at the bottom writes them all at once.
type Pending = { changes: Change[]; clear: () => void };
const PendingContext = createContext<(id: string, p: Pending | null) => void>(() => {});
let nextCardId = 0;

/**
 * One setting: a draft the user edits. The card shows "Not Applied" until the page's Save button
 * writes it to config.json.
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
  const report = useContext(PendingContext);
  const id = useRef(`card-${nextCardId++}`).current;
  const [draft, setDraft] = useState<{ v: T } | null>(null);
  const cur = draft ? draft.v : value;
  const dirty = draft !== null && JSON.stringify(draft.v) !== JSON.stringify(value);
  const changes = JSON.stringify(dirty ? (toChanges ? toChanges(cur) : [{ path: path ?? "", value: cur }]) : null);

  useEffect(() => {
    const list = JSON.parse(changes) as Change[] | null;
    report(id, list ? { changes: list, clear: () => setDraft(null) } : null);
  }, [changes, id, report]);
  useEffect(() => () => report(id, null), [id, report]);

  return (
    <View style={styles.card}>
      <View style={styles.row}>
        <Text style={styles.h2}>{title}</Text>
        <StatusPill dirty={dirty} theme={theme} />
      </View>
      <Text style={styles.muted}>{help}</Text>
      {children(cur, (v) => setDraft({ v }))}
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

/** A closed box showing the current choice; pressing it opens the list underneath. */
function Dropdown({
  value,
  options,
  onPick,
  placeholder,
  styles,
}: Kit & { value: string; options: Option[]; onPick: (id: string) => void; placeholder: string }) {
  const [open, setOpen] = useState(false);
  const current = options.find((o) => o.id === value);
  return (
    <View style={{ gap: 4 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={current?.label ?? placeholder}
        onPress={() => setOpen(!open)}
        style={[styles.input, { flexDirection: "row", justifyContent: "space-between", alignItems: "center", maxWidth: 480 }]}
      >
        <Text style={current ? styles.body1 : styles.danger}>{current?.label ?? placeholder}</Text>
        <Text style={styles.muted}>{open ? "▴" : "▾"}</Text>
      </Pressable>
      {open ? (
        <View style={styles.menu}>
          {options.map((o) => (
            <Pressable
              key={o.id}
              accessibilityRole="button"
              accessibilityLabel={o.label}
              onPress={() => {
                setOpen(false);
                onPick(o.id);
              }}
              style={[styles.menuItem, o.id === value ? styles.tabOn : null]}
            >
              <Text style={o.id === value ? styles.tabTextOn : styles.body1}>{o.label}</Text>
            </Pressable>
          ))}
        </View>
      ) : null}
    </View>
  );
}

const byCost = (a: ModelEntry, b: ModelEntry) => b.cost - a.cost;

/**
 * Pick the account first, then a model on it, most expensive first. Switching the account picks
 * that account's most expensive model, so the draft always names a real model.
 */
function ModelPicker({
  view,
  value,
  onPick,
  ...kit
}: Kit & { view: SettingsView; value: string; onPick: (key: string) => void }) {
  const accounts: Option[] = [];
  for (const m of [...view.models].sort(byCost)) {
    if (!accounts.some((a) => a.id === m.accountId)) accounts.push({ id: m.accountId, label: m.account });
  }
  const picked = view.models.find((m) => m.key === value);
  const [account, setAccount] = useState(picked?.accountId ?? "");
  const shown = picked?.accountId ?? account;
  const models = view.models.filter((m) => m.accountId === shown).sort(byCost);
  return (
    <View style={{ gap: 6 }}>
      <Dropdown
        {...kit}
        value={shown}
        options={accounts}
        placeholder="Pick an account"
        onPick={(id) => {
          setAccount(id);
          const top = view.models.filter((m) => m.accountId === id).sort(byCost)[0];
          if (top) onPick(top.key);
        }}
      />
      <Dropdown
        {...kit}
        value={value}
        options={models.map((m) => ({ id: m.key, label: modelName(m) }))}
        placeholder={value ? `${value} is not in the models list` : "Pick a model"}
        onPick={onPick}
      />
    </View>
  );
}

/** A role's pick: the model, plus this role's own reasoning and Fast. */
type Pick = { key: string; fast: boolean; effort: string };

// A model's own settings, the starting point when a role switches to it.
const modelPick = (view: SettingsView, key: string): Pick => {
  const m = view.models.find((e) => e.key === key);
  return { key, fast: m?.family === "codex" ? Boolean(m?.fast) : false, effort: m?.effort ?? "" };
};

const pickOf = (view: SettingsView, path: string, key: string): Pick => view.roles[path] ?? modelPick(view, key);

// Each role saves its own reasoning and Fast; other roles on the same model are untouched.
const pickChanges = (path: string, pick: Pick): Change[] => [
  { path, value: { use: pick.key, effort: pick.effort, fast: pick.fast } },
];

function RolePicker({
  view,
  value,
  onPick,
  ...kit
}: Kit & { view: SettingsView; value: Pick; onPick: (p: Pick) => void }) {
  const m = view.models.find((e) => e.key === value.key);
  return (
    <View style={{ gap: 6 }}>
      <ModelPicker {...kit} view={view} value={value.key} onPick={(key) => onPick(modelPick(view, key))} />
      {m ? (
        <>
          <Text style={kit.styles.muted}>Reasoning</Text>
          <Choices
            {...kit}
            value={value.effort || "default"}
            options={[{ id: "default", label: "Default" }, ...EFFORTS.map((e) => ({ id: e, label: capital(e) }))]}
            onPick={(e) => onPick({ ...value, effort: e === "default" ? "" : e })}
          />
          {m.family === "codex" ? (
            <>
              <Text style={kit.styles.muted}>Fast</Text>
              <Toggle {...kit} value={value.fast} onPick={(fast) => onPick({ ...value, fast })} />
            </>
          ) : null}
        </>
      ) : null}
    </View>
  );
}

// A fixed hint per role: how much intelligence the role needs. It never changes with the pick.
const HINTS: Record<string, string> = {
  auditor: "Suggested: Highest. It judges every verdict claim alone and catches what the Arbiter missed.",
  "seats.c1": "Suggested: Highest. The members do the analysis; the verdict is only as good as they are.",
  "seats.c2": "Suggested: Highest. The members do the analysis; the verdict is only as good as they are.",
  checker: "Suggested: Low. It only confirms that quoted lines exist and match what is cited.",
  writer: "Suggested: Medium. It rewrites a finished report and decides nothing.",
  tester: "Suggested: Medium. It writes one small test; the runner runs it.",
  "orchestration.implementer": "Suggested: High. It writes the code.",
  "orchestration.reviewerA": "Suggested: High. It finds and fixes what the Implementer got wrong.",
  "orchestration.reviewerB": "Suggested: High. The last check before a merge.",
  "orchestration.merger": "Suggested: Low. It only writes the PR text.",
  "loop.lead": "Suggested: Highest. It plans the tasks and decides when to ask the Committee again.",
};

function Hint({ path, styles }: Kit & { path: string }) {
  return HINTS[path] ? <Text style={styles.muted}>{HINTS[path]}</Text> : null;
}

function RoleCard({
  view,
  title,
  help,
  path,
  value,
  ...kit
}: Kit & {
  view: SettingsView;
  title: string;
  help: string;
  path: string;
  value: string;
}) {
  return (
    <SettingCard<Pick>
      title={title}
      help={help}
      value={pickOf(view, path, value)}
      toChanges={(p) => pickChanges(path, p)}
      {...kit}
    >
      {(draft, setDraft) => (
        <>
          <Hint {...kit} path={path} />
          <RolePicker {...kit} view={view} value={draft} onPick={setDraft} />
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
        take the seats, the checker checks each seat's new items, and the auditor checks the
        verdict. Any model can hold any role.
      </Text>
      <RoleCard
        {...kit}
        view={view}
        title="Auditor"
        help="Audits the verdict, one claim at a time. Use a strong model."
        path="auditor"
        value={c.auditor}
      />
      <RoleCard {...kit} view={view} title="Seat C1" help="The first member each round." path="seats.c1" value={c.c1} />
      <RoleCard {...kit} view={view} title="Seat C2" help="The second member each round." path="seats.c2" value={c.c2} />
      <RoleCard
        {...kit}
        view={view}
        title="Checker"
        help="Checks each seat's new items, and reads the evidence-run output."
        path="checker"
        value={c.checker}
      />
      <SettingCard
        {...kit}
        title="Research mode"
        help="On: /committee runs research mode. Members browse, run experiments and the result is a research report with no round limit. Off: /committee judges a decision. The Loop always runs decisions. Research mode needs the Writer below."
        path="researchMode"
        value={c.researchMode}
      >
        {(draft, setDraft) => <Toggle {...kit} value={draft} onPick={setDraft} />}
      </SettingCard>
      <RoleCard
        {...kit}
        view={view}
        title="Writer"
        help="Writes up the result of a research judgement. Needed for research mode; any family."
        path="writer"
        value={c.writer}
      />
      <RoleCard
        {...kit}
        view={view}
        title="Tester"
        help="Runs a small test in a throwaway worktree when a verdict needs evidence."
        path="tester"
        value={c.tester}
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
        help="The Implementer builds each task in its own worktree. Reviewer A reviews and fixes. Reviewer B is a fresh reviewer that must change nothing for the task to pass. The three save together."
        value={{
          implementer: pickOf(view, "orchestration.implementer", o.implementer),
          reviewerA: pickOf(view, "orchestration.reviewerA", o.reviewerA),
          reviewerB: pickOf(view, "orchestration.reviewerB", o.reviewerB),
        }}
        toChanges={(t) => [
          ...pickChanges("orchestration.implementer", t.implementer),
          ...pickChanges("orchestration.reviewerA", t.reviewerA),
          ...pickChanges("orchestration.reviewerB", t.reviewerB),
        ]}
      >
        {(draft, setDraft) => (
          <>
            {(["implementer", "reviewerA", "reviewerB"] as const).map((k) => (
              <View key={k} style={{ gap: 4 }}>
                <Text style={kit.styles.muted}>
                  {k === "implementer" ? "Implementer" : k === "reviewerA" ? "Reviewer A" : "Reviewer B"}
                </Text>
                <Hint {...kit} path={`orchestration.${k}`} />
                <RolePicker
                  {...kit}
                  view={view}
                  value={draft[k]}
                  onPick={(p) => setDraft({ ...draft, [k]: p })}
                />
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
      <SettingCard
        {...kit}
        title="Cross-review"
        help="On: both reviewers must look, and a reviewer other than the one who made the last change must find nothing to change. Off: one clean review passes."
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

type ModelDraft = Omit<ModelEntry, "key" | "account" | "accountId">;

function ModelCard({ entry, ...kit }: Kit & { entry: ModelEntry }) {
  const { key, account, accountId: _accountId, ...value } = entry;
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
        help={`${account}. Roles name this model by its short name, "${key}".`}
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
            <Text style={styles.muted}>Price rank (higher is more expensive; pickers list the most expensive first)</Text>
            <TextInput
              value={draft.cost ? String(draft.cost) : ""}
              onChangeText={(t) => setDraft({ ...draft, cost: Number(t.replace(/[^0-9.]/g, "")) || 0 })}
              placeholder="0"
              placeholderTextColor={kit.theme.colors.foregroundMuted}
              keyboardType="numeric"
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
      {[...view.models].sort(byCost).map((m) => (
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

  const [pending, setPending] = useState<Record<string, Pending>>({});
  const report = useMemo(
    () => (id: string, p: Pending | null) =>
      setPending((cur) => {
        if (!p && !(id in cur)) return cur;
        const next = { ...cur };
        if (p) next[id] = p;
        else delete next[id];
        return next;
      }),
    [],
  );
  const change = useChange();
  const [saveError, setSaveError] = useState<string | null>(null);
  const entries = Object.values(pending);
  const saveAll = () =>
    change.mutate(
      entries.flatMap((p) => p.changes),
      {
        onSuccess: (res) => {
          setSaveError(res.ok ? null : (res.error ?? "The save failed"));
          if (res.ok) for (const p of entries) p.clear();
        },
        onError: (e) => setSaveError(String(e)),
      },
    );

  const view = query.data;
  return (
    <PendingContext.Provider value={report}>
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
      {entries.length ? (
        <View style={[styles.row, { padding: 12, borderTopWidth: 1, borderColor: theme.colors.border }]}>
          <Button label="Save" busy={change.isPending} onPress={saveAll} styles={styles} />
          {saveError ? <Text style={styles.danger}>{saveError}</Text> : null}
        </View>
      ) : null}
    </View>
    </PendingContext.Provider>
  );
}
