# Paseo-Arbiter

여러 AI 에이전트가 **따로 판단하고, 서로 검증한 뒤, 코드를 병합하는** 파이프라인입니다.
AI 한 대의 답을 그대로 믿지 않고, 검증을 통과한 결과만 쓰려고 만든 개인 프로젝트입니다.
오픈소스 [Paseo](https://github.com/getpaseo/paseo)(Apache 2.0) 0.18.1을 바탕으로 합니다.

## 어떻게 동작하나

```mermaid
flowchart LR
  Q[문제] --> C1[위원 1]
  Q --> C2[위원 2]
  C1 --> V[Arbiter 판정]
  C2 --> V
  V --> A[Auditor 검토]
  A --> I[구현 에이전트]
  I --> R1[리뷰어 A]
  R1 --> R2[리뷰어 B]
  R2 -- 고칠 것이 있으면 --> R1
  R2 -- 고칠 것이 없으면 --> M[PR 병합]
```

- **Committee (판단):** 두 위원이 서로의 답을 보지 않고 같은 문제를 조사합니다. 모든 주장에 파일과 줄 번호를 붙이고, Arbiter가 합의와 이견을 정리합니다. 판정은 별도 Auditor가 주장별로 다시 검토합니다.
- **Orchestration (구현):** 계획을 작은 PR로 나눕니다. 구현한 에이전트가 아닌 리뷰어 두 명이 차례로 검토하고, 마지막 리뷰어가 고칠 것이 없다고 할 때만 병합합니다. 리뷰어가 코드를 바꿨는지는 AI의 말이 아니라 Git 기록으로 판단합니다.
- **Arbiter Loop:** 판단부터 구현까지 자동으로 이어서 실행합니다.

## 코드 위치

| 위치 | 내용 |
| --- | --- |
| [rainxk2/Skills](https://github.com/rainxk2/Skills) | Committee, Orchestration, Arbiter Loop 본체와 테스트 |
| [`committee-plugin`](committee-plugin) | 역할별 모델을 고르는 Arbiter 설정 화면, 그룹 채팅 |
| [`memory-plugin`](memory-plugin) | 저장소별 프로젝트 메모리, Coordinator 화면 |
| 나머지 (`packages` 등) | 원본 Paseo와 일부 수정. 수정 내용은 아래 영문 설명 참고 |

---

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
stay as they are. The app download goes through GitHub CLI: the script installs it if
needed and opens its sign-in once.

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
