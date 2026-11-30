# Paseo 0.18.1 + Arbiter panel

This repository holds the complete Paseo 0.18.1 source with a few fork changes, plus
`committee-plugin`, the **Arbiter** settings panel. The Committee and Orchestration skills
are not here: install them from [rainxk2/Skills](https://github.com/rainxk2/Skills). The panel
edits the `~/.committee/config.json` those skills read.

Fork changes to Paseo itself:

- The **Desktop updates** setting defaults to **Never check**, so the app does not update itself
  to stock Paseo. **Check for updates** still works by hand. Installing an official Paseo update
  replaces this build; run `setup.cmd` again to restore it.
- Custom provider profiles show their base provider's icon, and the model selector names the
  account.
- Usage shows the Claude logins kept by provider profiles.
- Plugin screens have a back arrow.
- `paseo permit ls --json` includes each request's tool input.
- The file explorer can open files outside the workspace **read-only**. It lists, previews and
  downloads them, but writing, creating, duplicating, renaming and deleting work only inside a
  workspace.
- Claude models have no **Fast** toggle, because Claude Fast needs paid usage credits. Codex Fast
  is unchanged.
- Plugins can add a section to a project's settings screen (`addProjectSettingsSection`). The
  project memory below uses it.

## Project memory

`memory-plugin` gives each repo one memory that every agent reads: its goal, where each part lives
and how to reach it (Map, with Access inside), the decisions made and the work in progress. The file
is `Documents\.arbiter-memory\<repo>\memory.md`, outside the repo.

- Every Paseo chat that opens in the repo, or in one of its worktrees, starts with the memory.
- Edit it in Paseo: right-click the project in the sidebar, **Open project settings**, **Memory**.
  The same cards open from **Memory** in the sidebar, where you pick the project first. The sidebar
  screen uses stock Paseo's plugin points, so it also shows in a browser that loads the app from
  app.paseo.sh; the Project settings section needs this fork's app. Ongoing work is read-only there. A change an agent made during an unattended run that replaced an
  earlier entry shows as a flag with **Keep new** and **Put old back**.
- The Orchestrator, the Arbiter and the coordinator write it through the `project-memory` skill in
  [rainxk2/Skills](https://github.com/rainxk2/Skills), which also tells Committee and Orchestration
  agents where it is. The rules of the file live in that skill; `memory-plugin/server/memory.ts`
  repeats them.
- **Notes** lists the other files the coordinator wrote for agents (`notes\` beside the memory).
  Open one to read it, or delete it.

## Coordinator

The same plugin adds **Coordinator** to the sidebar: one coordinator chat per repo, the chat you
talk to about that repo.

- Pick a project, then **Open coordinator chat**. The first press starts the chat with the model on
  the Coordinator card (Arbiter panel, **Coordinator** tab); later presses open the same chat.
- The screen lists the chats the coordinator started, each Working, Needs you or Done. Press one to
  open its chat. A chat that needs you shows its question under its title.
- When a chat the coordinator started ends a turn, the plugin tells the coordinator. Paseo's own
  tool injection (`daemon.mcp.injectIntoAgents`) stays off: turning it on would hand every chat on
  the host Paseo's agent tools.
- The **Coordinator** tab has four cards: Coordinator, Thread (the normal chats it starts), Arbiter
  (a Committee or Arbiter Loop it starts when asked) and Watcher (tells the coordinator when a chat
  it started looks hung). Fast on a Codex model is applied by the plugin when the chat is created,
  because the `paseo` CLI has no switch for it.
- What the coordinator does and may not do is the `coordinator` skill in
  [rainxk2/Skills](https://github.com/rainxk2/Skills). `memory-plugin/server/coordinator.ts`
  repeats that skill's file layout and its model-to-provider mapping.

The original Paseo introduction is in [PASEO-UPSTREAM.md](PASEO-UPSTREAM.md). 한국어 설치
안내는 [SETUP.ko.md](SETUP.ko.md)에 있습니다.

## Setup on Windows x64

Download or clone this repository, then double-click `setup.cmd`. It:

1. installs Node.js 24 through `winget` when needed,
2. installs the verified custom Paseo release (`install-paseo.ps1`, checked against
   `installer.sha256`) and starts it, and
3. builds the Arbiter panel and installs it into Paseo (`committee-plugin/setup.mjs`). Plugins
   are unsandboxed code, so it asks before turning Paseo's plugin switch on.

It installs no skills and writes nothing under `~/.committee`. Your Paseo accounts and settings
stay as they are. Because this repository is private, the app download needs GitHub access: the
script installs GitHub CLI if needed and opens its sign-in once.

`setup.cmd` then installs the Project Memory plugin (`memory-plugin/setup.mjs`).

To reinstall only the app, run
`powershell -NoProfile -ExecutionPolicy Bypass -File .\install-paseo.ps1`. To rebuild and reload
only the panel, run `node committee-plugin/setup.mjs`; `--check` reports its state without
changing anything.

On other systems, install Paseo 0.18.1 yourself, then run `sh setup.sh` for the panel.

## Building the Windows installer

`.github/workflows/windows-build.yml` builds the installer on every push to `paseo-0.18.1` and
keeps it as the `paseo-windows-x64` artifact with its SHA-256. Builds are not byte-for-byte
reproducible, so take the hash from the run you publish. Publish the exe to a release, then point
`install-paseo.ps1` at that tag and put the hash in `installer.sha256`.

## Optional long context for Codex

Each Codex login has its own `config.toml` in its `CODEX_HOME`. For a model with a documented
1,050,000-token context window, such as [GPT-6 Sol](https://developers.openai.com/api/docs/models/gpt-6-sol),
you can opt in to the full window in that login's config:

```toml
model_context_window = 1050000
model_auto_compact_token_limit = 900000
```

Apply this to each Codex home you use, after checking the selected model's documented limit. API
requests over 272,000 input tokens can cost more.
