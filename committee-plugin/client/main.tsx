import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import {
  BUBBLE_COLORS,
  EFFORTS,
  MERGE_METHODS,
  PR_LANGUAGES,
  readSettings,
  writeSettings,
  type Change,
  type ModelEntry,
  type SettingsView,
} from "../shared/rpc";
import { modelName } from "../shared/models";

type Tab = "committee" | "orchestration" | "coordinator" | "groupChat";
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
      // One row that scrolls sideways: wrapped on a phone, the second row overlapped the cards.
      tabsBar: { flexGrow: 0, flexShrink: 0 },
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


const capital = (w: string) => (w ? w[0].toUpperCase() + w.slice(1) : w);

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
  view: all,
  value,
  onPick,
  family,
  ...kit
}: Kit & {
  view: SettingsView;
  value: string;
  onPick: (key: string) => void;
  /** Only the models this returns true for are offered (a Group Chat seat holds one company). */
  family?: (family: string) => boolean;
}) {
  const view = family ? { ...all, models: all.models.filter((m) => family(m.family)) } : all;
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

/** A role's pick: the model, plus this role's own reasoning, Fast and permission. */
type Pick = { key: string; fast: boolean; effort: string; permission: string };

// A model's own settings, the starting point when a role switches to it. The permission stays.
const modelPick = (view: SettingsView, key: string, permission: string): Pick => {
  const m = view.models.find((e) => e.key === key);
  return { key, fast: m?.family === "codex" ? Boolean(m?.fast) : false, effort: m?.effort ?? "", permission };
};

const pickOf = (view: SettingsView, path: string, key: string): Pick => {
  const r = view.roles[path];
  return r ? { ...r, permission: r.permission ?? "read-only" } : modelPick(view, key, "read-only");
};

// Each role saves its own reasoning, Fast and permission; other roles on the same model are untouched.
const pickChanges = (path: string, pick: Pick): Change[] => [
  { path, value: { use: pick.key, effort: pick.effort, fast: pick.fast, permission: pick.permission } },
];

// The same three levels for every family, named the way each CLI names them.
const permissionOptions = (family: string, seat: boolean): Option[] => [
  ...(seat ? [{ id: "auto", label: "Automatic" }] : []),
  { id: "read-only", label: "Read-only" },
  { id: "edit", label: family === "codex" ? "Workspace-write" : "Accept edits" },
  { id: "full", label: family === "claude" ? "Bypass" : "Full access" },
];

// A fixed permission suggestion per role. It never blocks or changes with the pick.
const PERMISSION_HINTS: Record<string, string> = {
  "seats.c1": "Suggested: Automatic. Read-only in a decision, Bypass or Full access in research.",
  "seats.c2": "Suggested: Automatic. Read-only in a decision, Bypass or Full access in research.",
  checker: "Suggested: Read-only.",
  auditor: "Suggested: Read-only.",
  tester: "Suggested: Bypass or Full access.",
  writer: "Suggested: Bypass or Full access.",
  watcher: "Suggested: Bypass or Full access.",
  "orchestration.orchestrator": "Suggested: Bypass or Full access.",
  "orchestration.implementer": "Suggested: Bypass or Full access.",
  "orchestration.reviewerA": "Suggested: Bypass or Full access.",
  "orchestration.reviewerB": "Suggested: Bypass or Full access.",
  "orchestration.merger": "Suggested: Read-only.",
  "orchestration.watcher": "Suggested: Bypass or Full access.",
  "coordinator.coordinator": "Suggested: Bypass or Full access.",
  "coordinator.thread": "Suggested: Bypass or Full access.",
  "coordinator.arbiter": "Suggested: Bypass or Full access.",
  "coordinator.watcher": "Suggested: Bypass or Full access.",
};

function RolePicker({
  view,
  path,
  value,
  onPick,
  family,
  noPermission,
  ...kit
}: Kit & {
  view: SettingsView;
  path: string;
  value: Pick;
  onPick: (p: Pick) => void;
  family?: (family: string) => boolean;
  /** The role's permission is fixed (the Subagent only reads), so no picker shows. */
  noPermission?: boolean;
}) {
  const m = view.models.find((e) => e.key === value.key);
  return (
    <View style={{ gap: 6 }}>
      <ModelPicker
        {...kit}
        family={family}
        view={view}
        value={value.key}
        onPick={(key) => onPick(modelPick(view, key, value.permission))}
      />
      {m ? (
        <>
          <Text style={kit.styles.muted}>Reasoning</Text>
          <Choices
            {...kit}
            value={value.effort || "default"}
            options={[
              { id: "default", label: "Default" },
              ...(m.efforts?.length ? m.efforts : EFFORTS).map((e) => ({ id: e, label: capital(e) })),
            ]}
            onPick={(e) => onPick({ ...value, effort: e === "default" ? "" : e })}
          />
          {m.family === "codex" ? (
            <>
              <Text style={kit.styles.muted}>Fast</Text>
              <Toggle {...kit} value={value.fast} onPick={(fast) => onPick({ ...value, fast })} />
            </>
          ) : null}
          {noPermission ? null : (
            <>
              <Text style={kit.styles.muted}>Permission</Text>
              {PERMISSION_HINTS[path] ? <Text style={kit.styles.muted}>{PERMISSION_HINTS[path]}</Text> : null}
              <Choices
                {...kit}
                value={value.permission}
                options={permissionOptions(m.family, path === "seats.c1" || path === "seats.c2")}
                onPick={(permission) => onPick({ ...value, permission })}
              />
            </>
          )}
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
  watcher: "Suggested: Low. It only reads the agents' latest output.",
  "orchestration.orchestrator": "Suggested: Highest.",
  "orchestration.implementer": "Suggested: High. It writes the code.",
  "orchestration.reviewerA": "Suggested: High. It finds and fixes what the Implementer got wrong.",
  "orchestration.reviewerB": "Suggested: High. The last check before a merge.",
  "orchestration.merger": "Suggested: Low. It only writes the PR text.",
  "orchestration.watcher": "Suggested: Low. It only reads the agents' latest output.",
  "coordinator.coordinator": "Suggested: High.",
  "coordinator.thread": "Suggested: High.",
  "coordinator.arbiter": "Suggested: High.",
  "coordinator.watcher": "Suggested: Low. It only reads the threads' latest output.",
  "coordinator.subagent": "Suggested: a fast model on Medium. It answers quick lookups and checks.",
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
          <RolePicker {...kit} view={view} path={path} value={draft} onPick={setDraft} />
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
      <SettingCard
        {...kit}
        title="Report language"
        help="The language of the research report. Korean uses the Humanizer skill below and keeps technical terms in English."
        path="reportLanguage"
        value={c.reportLanguage}
      >
        {(draft, setDraft) => (
          <Choices
            {...kit}
            value={draft}
            options={[
              { id: "english", label: "English" },
              { id: "korean", label: "Korean" },
            ]}
            onPick={setDraft}
          />
        )}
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
      <RoleCard
        {...kit}
        view={view}
        title="Watcher"
        help="Checks every running agent every 5 minutes. When one looks hung, it messages the Arbiter. If the Arbiter itself dies, or hangs with no heartbeat for 20 minutes, it starts a new Arbiter that carries on. Crashes are restarted by the script, every time."
        path="watcher"
        value={c.watcher}
      />
      <TextCard
        {...kit}
        title="Humanizer skill"
        help="The skill the Writer uses for a Korean report, so it reads as natural Korean (for example k-humanizer). Leave empty for none."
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
        Who builds. In the Arbiter Loop the Arbiter starts the Orchestrator; with /orchestration the chat is the Orchestrator. Each task gets an Implementer,
        then Reviewer A fixes until nothing is left, then a fresh Reviewer B must find nothing to
        change. The Merger writes the PR, and the script opens and merges it.
      </Text>
      <RoleCard
        {...kit}
        view={view}
        title="Orchestrator"
        help="When the Arbiter Loop reaches a verdict, the Arbiter starts the Orchestrator, which runs Orchestration: it plans the tasks, judges escalations and writes the report."
        path="orchestration.orchestrator"
        value={o.orchestrator}
      />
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
                  path={`orchestration.${k}`}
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
      <RoleCard
        {...kit}
        view={view}
        title="Watcher"
        help="Checks every running agent every 5 minutes. When one looks hung, it messages the Orchestrator. If the Orchestrator itself dies, or hangs with no heartbeat for 20 minutes, it starts a new Orchestrator that carries on. Crashes are restarted by the script, every time."
        path="orchestration.watcher"
        value={o.watcher}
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

function CoordinatorTab({ view, ...kit }: Kit & { view: SettingsView }) {
  const c = view.coordinator;
  return (
    <>
      <Text style={kit.styles.muted}>
        One coordinator per repo: the chat you talk to about that repo. Open it from Coordinator in
        the sidebar. It answers quick things itself and starts normal chats and simple fixes on its
        own. It starts a Committee, an Orchestration or an Arbiter Loop only when you ask.
      </Text>
      <RoleCard
        {...kit}
        view={view}
        title="Coordinator"
        help="The coordinator chat itself. A change applies to the next coordinator chat that is opened; one that is already open keeps its model."
        path="coordinator.coordinator"
        value={c.coordinator}
      />
      <RoleCard
        {...kit}
        view={view}
        title="Thread"
        help="The normal chats and simple fixes the coordinator starts on its own."
        path="coordinator.thread"
        value={c.thread}
      />
      <RoleCard
        {...kit}
        view={view}
        title="Arbiter"
        help="The Arbiter chat the coordinator starts when you ask it for a Committee or an Arbiter Loop. An Orchestration it starts uses the Orchestrator card on the Orchestration tab."
        path="coordinator.arbiter"
        value={c.arbiter}
      />
      <RoleCard
        {...kit}
        view={view}
        title="Watcher"
        help="Checks every running agent every 5 minutes. When a thread looks hung, it messages the coordinator. If the coordinator itself dies, or hangs with no heartbeat for 20 minutes, it gets the coordinator going again."
        path="coordinator.watcher"
        value={c.watcher}
      />
      <SubagentCard {...kit} view={view} />
    </>
  );
}

type SubagentPick = { pick: Pick; on: boolean };

/**
 * One subagent slot: the model and reasoning the coordinator calls for quick asks (lookups, checks,
 * short questions), up to 10 copies at once, instead of opening a thread. It only reads. With no
 * model picked it uses the Thread card's model.
 */
function SubagentCard({ view, ...kit }: Kit & { view: SettingsView }) {
  const path = "coordinator.subagent";
  const c = view.coordinator;
  return (
    <SettingCard<SubagentPick>
      {...kit}
      title="Subagent"
      help="For quick asks (a lookup, a check, a short question) the coordinator calls copies of this model, up to 10 at once, and answers you itself instead of opening a thread. Subagents only read. With no model picked, it uses the Thread card's model. Off: the coordinator calls none."
      value={{ pick: { ...pickOf(view, path, c.subagent), permission: "read-only" }, on: c.subagentOn }}
      toChanges={({ pick, on }) => [
        {
          path,
          value: { use: pick.key, effort: pick.effort, fast: pick.fast, permission: "read-only", on },
        },
      ]}
    >
      {(draft, setDraft) => (
        <>
          <Toggle {...kit} value={draft.on} onPick={(on) => setDraft({ ...draft, on })} />
          <Hint {...kit} path={path} />
          <RolePicker
            {...kit}
            view={view}
            path={path}
            value={draft.pick}
            onPick={(pick) => setDraft({ ...draft, pick })}
            noPermission
          />
        </>
      )}
    </SettingCard>
  );
}

type SeatPick = { pick: Pick; color: string };

const SEAT_CARDS: {
  seat: "claude" | "gpt" | "third";
  title: string;
  help: string;
  family: (f: string) => boolean;
}[] = [
  {
    seat: "claude",
    title: "Claude",
    help: "The Claude model in the room. Call it alone with @claude.",
    family: (f) => f === "claude",
  },
  {
    seat: "gpt",
    title: "GPT",
    help: "The GPT model in the room. Call it alone with @gpt.",
    family: (f) => f === "codex",
  },
  {
    seat: "third",
    title: "Third model",
    help: "A model from a third company. While this card is empty, this seat is not in the room.",
    family: (f) => f !== "claude" && f !== "codex",
  },
];

/** The bubble colour: the theme's own, or one of the fixed colours. */
function ColorPicker({ value, onPick, styles, theme }: Kit & { value: string; onPick: (c: string) => void }) {
  return (
    <View style={styles.row}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Default colour"
        onPress={() => onPick("")}
        style={[styles.tab, value === "" ? styles.tabOn : styles.ghost]}
      >
        <Text style={value === "" ? styles.tabTextOn : styles.ghostText}>Default</Text>
      </Pressable>
      {BUBBLE_COLORS.map((c) => (
        <Pressable
          key={c}
          accessibilityRole="button"
          accessibilityLabel={c}
          onPress={() => onPick(c)}
          style={{
            width: 30,
            height: 30,
            borderRadius: 15,
            backgroundColor: c,
            borderWidth: c === value ? 3 : 1,
            borderColor: c === value ? theme.colors.foreground : theme.colors.border,
          }}
        />
      ))}
    </View>
  );
}

function GroupChatTab({ view, ...kit }: Kit & { view: SettingsView }) {
  const g = view.groupChat;
  return (
    <>
      <Text style={kit.styles.muted}>
        Who is in the group chat. Open it in a workspace from the new tab menu, next to a new chat.
        A message with no @ goes to every model here; @claude, @gpt or the third model's @name goes only to that model. Every
        called model answers at the same time, and their replies show together once all are done.
      </Text>
      {SEAT_CARDS.map((card) => {
        const path = `groupChat.${card.seat}`;
        const offered = view.models.filter((m) => card.family(m.family));
        return (
          <SettingCard<SeatPick>
            {...kit}
            key={card.seat}
            title={card.title}
            help={card.help}
            value={{ pick: pickOf(view, path, g[card.seat]), color: g.colors[card.seat] }}
            toChanges={(d) => [
              ...(d.pick.key ? pickChanges(path, d.pick) : [{ path, value: "" }]),
              { path: `groupChat.colors.${card.seat}`, value: d.color },
            ]}
          >
            {(draft, setDraft) => (
              <>
                {offered.length ? (
                  <RolePicker
                    {...kit}
                    view={view}
                    path={path}
                    family={card.family}
                    value={draft.pick}
                    onPick={(pick) => setDraft({ ...draft, pick })}
                  />
                ) : (
                  <Text style={kit.styles.muted}>No models from a third company are set up yet.</Text>
                )}
                {card.seat === "third" && draft.pick.key ? (
                  <Button
                    ghost
                    label="Leave empty"
                    styles={kit.styles}
                    onPress={() => setDraft({ ...draft, pick: { ...draft.pick, key: "" } })}
                  />
                ) : null}
                <Text style={kit.styles.muted}>Bubble colour</Text>
                <ColorPicker {...kit} value={draft.color} onPick={(color) => setDraft({ ...draft, color })} />
              </>
            )}
          </SettingCard>
        );
      })}
      <SettingCard<string>
        {...kit}
        title="You"
        help="The colour of your own bubbles in the group chat."
        path="groupChat.colors.andy"
        value={g.colors.andy}
      >
        {(draft, setDraft) => (
          <>
            <Text style={kit.styles.muted}>Bubble colour</Text>
            <ColorPicker {...kit} value={draft} onPick={setDraft} />
          </>
        )}
      </SettingCard>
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
    { id: "coordinator", label: "Coordinator" },
    { id: "groupChat", label: "Group Chat" },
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
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.tabsBar}
        contentContainerStyle={styles.tabs}
      >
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
      </ScrollView>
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
                {tab === "coordinator" ? <CoordinatorTab view={view} {...kit} /> : null}
                {tab === "groupChat" ? <GroupChatTab view={view} {...kit} /> : null}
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
