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
