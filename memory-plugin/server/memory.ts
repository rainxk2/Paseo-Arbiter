// The project memory file, for the Memory section and the chat hook. Node lives only in this file.
//
// One memory per repo: Documents/.arbiter-memory/<repo folder name>/memory.md. The format and the
// rules are those of the project-memory skill (rainxk2/Skills, project-memory/lib/store.mjs),
// repeated here because a plugin cannot import the skills. Change both together.

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { MemoryEdit, MemoryItem, MemoryView } from "../shared/rpc";

type Section = "map" | "access" | "decisions" | "notes" | "work" | "flags";
type Memory = Omit<MemoryView, "file" | "exists"> & { name: string; repo: string };

const PREFIX: Record<Section, string> = {
  map: "M",
  access: "A",
  decisions: "D",
  notes: "N",
  work: "W",
  flags: "F",
};
const HEADING: Record<Section, string> = {
  map: "## Map",
  access: "### Access",
  decisions: "## Decisions",
  notes: "## Notes",
  work: "## Ongoing work",
  flags: "## Flags",
};
const USER = "Andy";

export function memoryHome(): string {
  if (process.env.ARBITER_MEMORY_HOME) return path.resolve(process.env.ARBITER_MEMORY_HOME);
  return path.join(homedir(), "Documents", ".arbiter-memory");
}

export const memoryFile = (repo: string) =>
  path.join(memoryHome(), path.basename(path.resolve(repo)), "memory.md");

/** The folder of extra files the coordinator writes for agents, beside memory.md. */
const notesDir = (repo: string) => path.join(path.dirname(memoryFile(repo)), "notes");
const NOTE_NAME = /^[a-z0-9][a-z0-9-]{0,59}\.md$/;

/**
 * The main checkout of the repo `dir` is in, without running git: a worktree's `.git` is a file
 * that points into the main repo's `.git/worktrees/<name>`, whose `commondir` leads back to `.git`.
 */
export function repoRoot(dir: string): string | null {
  let at = path.resolve(dir);
  for (;;) {
    const dotGit = path.join(at, ".git");
    if (existsSync(dotGit)) {
      try {
        if (statSync(dotGit).isDirectory()) return at;
        const gitDir = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"))?.[1]?.trim();
        if (!gitDir) return at;
        const resolved = path.resolve(at, gitDir);
        const commonFile = path.join(resolved, "commondir");
        const common = existsSync(commonFile)
          ? path.resolve(resolved, readFileSync(commonFile, "utf8").trim())
          : resolved;
        return path.basename(common) === ".git" ? path.dirname(common) : at;
      } catch {
        return at;
      }
    }
    const up = path.dirname(at);
    if (up === at) return null;
    at = up;
  }
}

// Things that look like a real secret. Access says where a key is kept, never the key.
const SECRET_PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*(PRIVATE KEY|CERTIFICATE)/, "a private key"],
  [/\bssh-(rsa|ed25519|dss) AAAA[0-9A-Za-z+/]{20,}/, "an SSH key"],
  [/\b(sk|rk|pk)-[A-Za-z0-9_-]{20,}/, "an API key"],
  [/\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}/, "a GitHub token"],
  [/\bxox[abpr]-[A-Za-z0-9-]{10,}/, "a Slack token"],
  [/\bAKIA[0-9A-Z]{16}\b/, "an AWS key"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/, "a Google API key"],
  [/\b(password|passwd|pwd|secret|token|api[_-]?key)\s*[:=]\s*\S{4,}/i, "a password or token"],
  // 40+ characters with a digit, a lower-case and an upper-case letter. Paths and long hyphenated
  // names pass.
  [
    /(?<![\w/\\.:-])(?=[A-Za-z0-9+_=-]*\d)(?=[A-Za-z0-9+_=-]*[a-z])(?=[A-Za-z0-9+_=-]*[A-Z])[A-Za-z0-9+_=-]{40,}(?![\w/\\.:-])/,
    "a long random string (it looks like a key)",
  ],
];

function guard(text: string): void {
  for (const [re, what] of SECRET_PATTERNS) {
    if (re.test(text)) {
      throw new Error(
        `Not saved: this looks like ${what}. The memory records where a key is kept (a file path or a vault name), never the key itself.`,
      );
    }
  }
}

const today = () => new Date().toISOString().slice(0, 10);
const oneLine = (t: string) =>
  String(t ?? "")
    .replace(/\s*\r?\n\s*/g, " ")
    .trim();

function emptyMemory(repo: string): Memory {
  return {
    name: path.basename(repo),
    repo,
    goal: { text: "", by: "", date: "" },
    map: [],
    access: [],
    decisions: [],
    notes: [],
    work: [],
    flags: [],
  };
}

const ITEM = /^- \*\*([A-Z]\d+)\*\*(?: `([^`]*)`)? (.*?)(?: _\(([^()]*), (\d{4}-\d{2}-\d{2})\)_)?$/;

function parse(text: string, repo: string): Memory {
  const mem = emptyMemory(repo);
  let section: Section | "goal" | null = null;
  const goal: string[] = [];
  for (const raw of text.replace(/^﻿/, "").split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (line.startsWith("# Project memory:")) {
      mem.name = line.slice("# Project memory:".length).trim() || mem.name;
      continue;
    }
    if (line === "## Goal") {
      section = "goal";
      continue;
    }
    const heading = (Object.keys(HEADING) as Section[]).find((key) => HEADING[key] === line);
    if (heading) {
      section = heading;
      continue;
    }
    if (/^#{1,3} /.test(line)) {
      section = null;
      continue;
    }
    if (section === "goal") {
      const by = /^_\(([^()]*), (\d{4}-\d{2}-\d{2})\)_$/.exec(line);
      if (by) {
        mem.goal.by = by[1];
        mem.goal.date = by[2];
      } else goal.push(line);
      continue;
    }
    if (section) {
      const m = ITEM.exec(line);
      if (m) {
        mem[section].push({
          id: m[1],
          ref: m[2] ?? "",
          text: m[3],
          by: m[4] ?? "",
          date: m[5] ?? "",
        });
      }
    }
  }
  mem.goal.text = goal.join("\n").trim();
  if (mem.goal.text === "(not written yet)") mem.goal.text = "";
  return mem;
}

const itemLine = (i: MemoryItem) =>
  `- **${i.id}**${i.ref ? ` \`${oneLine(i.ref).replace(/`/g, "'")}\`` : ""} ${oneLine(i.text)}${
    i.by ? ` _(${oneLine(i.by).replace(/[()]/g, "")}, ${i.date || today()})_` : ""
  }`;

function render(mem: Memory): string {
  const list = (items: MemoryItem[]) => (items.length ? items.map(itemLine) : ["(none yet)"]);
  const out = [
    `# Project memory: ${mem.name}`,
    "",
    `Repo: ${mem.repo}`,
    "",
    "Every agent reads this file before it starts and whenever it is unsure. Only the Orchestrator, the Arbiter and the coordinator change it, with the project-memory command (Andy edits it in Paseo, on the Memory screen). Never write a key, password or token here: write where it is kept.",
    "",
    "## Goal",
    "",
    mem.goal.text || "(not written yet)",
  ];
  if (mem.goal.text && mem.goal.by) out.push("", `_(${mem.goal.by}, ${mem.goal.date || today()})_`);
  out.push(
    "",
    HEADING.map,
    "",
    ...list(mem.map),
    "",
    HEADING.access,
    "",
    ...list(mem.access),
    "",
    HEADING.decisions,
    "",
    ...list(mem.decisions),
  );
  if (mem.notes.length) {
    out.push(
      "",
      HEADING.notes,
      "",
      "Other files the coordinator wrote for agents, in the notes folder beside this file. Read one when its line fits your work.",
      "",
      ...mem.notes.map(itemLine),
    );
  }
  out.push("", HEADING.work, "", ...list(mem.work));
  if (mem.flags.length) {
    out.push(
      "",
      HEADING.flags,
      "",
      "Changes made during unattended runs that replaced an earlier entry. Andy keeps or undoes each one on the Memory screen.",
      "",
      ...mem.flags.map(itemLine),
    );
  }
  return `${out.join("\n")}\n`;
}

function load(repo: string): { file: string; mem: Memory; exists: boolean } {
  const file = memoryFile(repo);
  if (!existsSync(file)) return { file, mem: emptyMemory(repo), exists: false };
  return { file, mem: parse(readFileSync(file, "utf8"), repo), exists: true };
}

/** Runs `change(mem)` under the memory's lock (the one the skill's command takes) and saves. */
async function update(repo: string, change: (mem: Memory) => void): Promise<void> {
  const file = memoryFile(repo);
  mkdirSync(path.dirname(file), { recursive: true });
  const lock = `${file}.lock`;
  for (let waited = 0; ; waited += 100) {
    try {
      writeFileSync(lock, String(process.pid), { flag: "wx" });
      break;
    } catch {
      // A lock older than a minute belongs to a writer that died.
      try {
        if (Date.now() - statSync(lock).mtimeMs > 60000) rmSync(lock, { force: true });
      } catch {
        /* the lock went away by itself */
      }
      if (waited > 20000) throw new Error("The memory is being written by an agent. Try again.");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  try {
    const mem = load(repo).mem;
    mem.repo = path.resolve(repo);
    change(mem);
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, render(mem));
    renameSync(tmp, file);
  } finally {
    rmSync(lock, { force: true });
  }
}

const sectionOf = (id: string): Section | null =>
  (Object.keys(PREFIX) as Section[]).find((key) => PREFIX[key] === id[0]?.toUpperCase()) ?? null;

const nextId = (mem: Memory, section: Section) =>
  `${PREFIX[section]}${Math.max(0, ...mem[section].map((i) => Number(i.id.slice(1)) || 0)) + 1}`;

export function readMemoryImpl(repoRootPath: string): MemoryView {
  const { file, mem, exists } = load(repoRootPath);
  const { name: _name, repo: _repo, ...view } = mem;
  return { file, exists, ...view };
}

type Result = { ok: boolean; error: string | null };

const attempt = async (run: () => Promise<void>): Promise<Result> => {
  try {
    await run();
    return { ok: true, error: null };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
};

/** Andy's edits from the Memory section. Flags are never edited this way; Ongoing work is only deleted. */
export function saveMemoryImpl(repoRootPath: string, edits: MemoryEdit[]): Promise<Result> {
  return attempt(async () => {
    for (const edit of edits) if ("text" in edit) guard(edit.text);
    await update(repoRootPath, (mem) => {
      for (const edit of edits) {
        if (edit.op === "goal") {
          const text = edit.text.trim();
          mem.goal = text ? { text, by: USER, date: today() } : { text: "", by: "", date: "" };
          continue;
        }
        if (edit.op === "add") {
          const text = oneLine(edit.text);
          if (text) {
            mem[edit.section].push({
              id: nextId(mem, edit.section),
              ref: "",
              text,
              by: USER,
              date: today(),
            });
          }
          continue;
        }
        const section = sectionOf(edit.id);
        if (!section || section === "flags") {
          throw new Error(`${edit.id} cannot be edited here.`);
        }
        const index = mem[section].findIndex((item) => item.id === edit.id);
        // An agent removed it since the screen loaded: nothing left to change.
        if (index < 0) continue;
        if (section === "work") {
          // The Orchestrator or Arbiter writes these. Andy can delete one a stopped run left behind.
          if (edit.op !== "remove") throw new Error("Ongoing work is written by the Orchestrator or Arbiter.");
          mem.work.splice(index, 1);
          continue;
        }
        if (section === "notes") {
          // Only the coordinator writes a note. Andy can delete one: its line and its file.
          if (edit.op !== "remove") throw new Error("A note is written by the coordinator.");
          const [note] = mem.notes.splice(index, 1);
          if (NOTE_NAME.test(note.ref))
            rmSync(path.join(notesDir(repoRootPath), note.ref), { force: true });
          continue;
        }
        const text = edit.op === "set" ? oneLine(edit.text) : "";
        if (text) mem[section][index] = { ...mem[section][index], text, by: USER, date: today() };
        else mem[section].splice(index, 1);
      }
    });
  });
}

const OLD = " Old: ";

/** "Keep new" drops the flag. "Put old back" also restores the text the flag kept. */
export function resolveFlagImpl(
  repoRootPath: string,
  id: string,
  action: "keep" | "restore",
): Promise<Result> {
  return attempt(() =>
    update(repoRootPath, (mem) => {
      const flag = mem.flags.find((item) => item.id === id);
      if (!flag) return;
      mem.flags = mem.flags.filter((item) => item.id !== id);
      if (action === "keep") return;
      const at = flag.text.indexOf(OLD);
      if (at < 0) return;
      const old = flag.text.slice(at + OLD.length);
      if (flag.ref === "Goal") {
        mem.goal = { text: old, by: USER, date: today() };
        return;
      }
      const section = sectionOf(flag.ref);
      if (!section || section === "work" || section === "flags" || section === "notes") return;
      const index = mem[section].findIndex((item) => item.id === flag.ref);
      const restored = { id: flag.ref, ref: "", text: old, by: USER, date: today() };
      if (index < 0) mem[section].push(restored);
      else mem[section][index] = restored;
    }),
  );
}

/** The text of one note file. The name comes from the memory's own line, never from a path. */
export function readNoteImpl(
  repoRootPath: string,
  name: string,
): { ok: boolean; error: string | null; text: string } {
  if (!NOTE_NAME.test(name)) return { ok: false, error: "That is not a note.", text: "" };
  const file = path.join(notesDir(repoRootPath), name);
  if (!existsSync(file)) return { ok: false, error: `The file is gone: ${file}`, text: "" };
  try {
    return { ok: true, error: null, text: readFileSync(file, "utf8") };
  } catch (e) {
    return { ok: false, error: (e as Error).message, text: "" };
  }
}

/** What a Paseo chat is told when it opens in a repo that has a memory, or null. */
export function chatNote(cwd: string): string | null {
  const repo = repoRoot(cwd);
  if (!repo) return null;
  const file = memoryFile(repo);
  if (!existsSync(file)) return null;
  let text: string;
  try {
    text = readFileSync(file, "utf8").replace(/^﻿/, "");
  } catch {
    return null;
  }
  return [
    `This repo has a project memory, at ${file}. It holds the project's goal, where each part lives and how to reach it (Map and Access), the decisions already made, the notes written for agents and the work in progress. Use it before you assume anything. It can change while you work, so read the file again when you are unsure. Never change that file yourself: only the Orchestrator, the Arbiter and the coordinator do, through the project-memory skill.`,
    "",
    "The memory as it is now:",
    "",
    text.trim(),
  ].join("\n");
}
