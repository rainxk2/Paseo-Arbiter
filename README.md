# Paseo 0.12.0 + Arbiter

This repository contains the complete Paseo 0.12.0 source and the Arbiter Committee,
Orchestration, and Loop tools. The desktop build disables automatic update checks and
install-on-quit; the manual **Settings → About → Check for updates** action remains available.
Manually installing an official Paseo update replaces this custom build; rerun `setup.cmd`
to restore it.
The original Paseo introduction is preserved in [PASEO-UPSTREAM.md](PASEO-UPSTREAM.md).

**Windows x64 one-click setup:** download this repository or clone it, then double-click
`setup.cmd`. It installs the verified custom Paseo release, starts the app, and runs the
existing guided Arbiter setup. Because this repository is private, GitHub access is required;
the script installs GitHub CLI if needed and opens its sign-in flow once. Existing local
Paseo accounts and configuration stay on the machine. To reinstall only the app, run
`powershell -NoProfile -ExecutionPolicy Bypass -File .\install-paseo.ps1`.

처음 설치한다면 [한국어 단계별 설정 가이드](SETUP.ko.md)를 순서대로 따라하세요.
설계 기록: [Committee 한국어](committee-implementation.ko.md) ·
[전체 루프 한국어](loop-architecture.ko.md) ·
[Committee English](committee-implementation.md) · [Full loop English](loop-architecture.md).

Committee compares two independent analyses of a plan. Orchestration finds, implements, and
reviews a decided change. Arbiter Loop connects them when you want the whole process to run through.
The runners use [Paseo](https://paseo.sh/) agents; the optional `committee-plugin` adds settings and
status pages in Paseo.

## Requirements

- Windows x64: `setup.cmd` installs this repository's custom Paseo 0.12.0 build. macOS:
  `setup.sh` does the same; the build is ad-hoc signed, not notarized. On Windows ARM64 or Linux,
  install Paseo 0.12.0 separately before running `setup.sh`.
- Node.js 24+. The Windows launcher tries to install or upgrade it through `winget`; the macOS
  launcher tries Homebrew when present. On other systems, install it before running setup.
- Logged-in provider CLIs for the providers you select. Committee can use two seats from one
  provider, though two different provider families give more independent opinions.
- Orchestration starts Cross-review in a fresh reviewer session. It may use the same provider and
  model as the first review; a different provider can add diversity of judgement.

Provider IDs, models, reasoning levels, and permission modes are **local choices**. Inspect them
with `paseo provider ls` and `paseo provider models <provider> --thinking`. No credentials or
machine-specific configuration need to go into this repository.

A custom provider that extends Codex can inherit the base model catalog even when its login cannot
run every model. Set that profile's `models` list in `~/.paseo/config.json` to the models its account
can actually use; this [replaces the inherited catalog](https://paseo.sh/docs/custom-providers).
The Committee and Orchestration pickers read the profile's own list. A displayed model is a
configuration choice, so verify account access with a short run before assigning it to a role.

## Guided setup

Download or clone this repository. On Windows, double-click `setup.cmd`; it installs Node.js if
needed, downloads and verifies the custom Paseo installer, closes the old desktop app, installs
and restarts Paseo, then runs the Arbiter setup. On macOS, `sh setup.sh` does the same. On Linux,
install Paseo separately and run `sh setup.sh`. The launchers check Node.js first; Windows uses `winget` and macOS uses Homebrew
when available. To check the Arbiter setup without reinstalling Paseo, use Node directly:

```text
node machinery/setup.mjs --check
node machinery/setup.mjs
```

The script asks for Korean or English, installs and updates compatible npm dependencies, audits and
tests them, installs the `loop` runners, asks you to choose primary and second-session provider
profiles, writes local role settings, and installs or reloads the Paseo plugin. If you use two Codex
logins, it can create a separate API-key home and profile after you enter the key in a hidden prompt.
It keeps existing settings; use `--reconfigure` to choose new profiles
(with a backup), or add `--configure-only` to change profiles without rebuilding dependencies
(it still syncs skills into any new Codex home). Use
`--modules committee` or `--modules orchestration` for a smaller installation,
and `--skip-plugin` if you do not want the UI. `--frozen-deps` keeps the tested lockfile versions.
If Paseo's global plugin switch is off, the script asks before enabling it. When you choose the
two-Codex-account path and Codex CLI is missing, the script installs that CLI through npm.
Each API-key owner still enters their own key. Setup then sends short, non-stored, billable API
probes for GPT-5.6 Luna and GPT-6 Luna and publishes only models that actually accept that key;
additional model IDs can be entered and verified too. Access may differ by account, so the list is
local to each machine. Non-Codex provider sign-in remains a user step;
see [SETUP.ko.md](SETUP.ko.md). Rerun with `--configure-only --reconfigure` if the API key's model
access changes later.

To rebuild the Windows installer from this source, run the desktop build with
`packages/desktop/electron-builder.local.yml` and `--publish never`; this keeps build output
local and never publishes to the upstream Paseo repository. The checked release binaries are
listed in `installer.sha256`.

To keep new Paseo subscription-Codex sessions out of the Codex desktop app's local history, opt in
with `node machinery/setup.mjs --configure-only --isolate-codex-history` (or pass
`--isolate-codex-history` to `setup.cmd` on first install). Setup creates a separate
`~/.codex-paseo-sub` home and asks you to sign in to the same ChatGPT subscription there once; it
does not copy auth files or change API credentials, model lists, or saved role choices. The API
profile's SQLite state is pinned to its existing API home. This separates
future local sessions; archive older entries in Codex if you also want them off the active list.
See [Codex state locations](https://learn.chatgpt.com/docs/config-file/environment-variables) and
[Paseo provider environment overrides](https://paseo.sh/docs/custom-providers).

## Manual install

Clone this repository, then run these commands from its root:

```text
node machinery/install.mjs --check --modules loop --no-configs
node machinery/install.mjs --modules loop --no-configs
node machinery/committee/tests/run-all.mjs
```

`loop` installs both Committee and Orchestration. For separate installations, use
`--modules committee`, `--modules orchestration`, or `--modules committee,orchestration`.
The installer copies the selected skills and shared runner library into the local skill homes;
it never starts an agent. `--check` only reports changes. Existing `~/.committee` settings are
preserved, and `--no-configs` leaves a fresh machine ready for its own settings.

For the settings UI, install the plugin after enabling plugins in Paseo Settings → Plugins:

```text
npm ci --prefix committee-plugin
npm run typecheck --prefix committee-plugin
```

Install the plugin from this checkout with an absolute path:

```powershell
# PowerShell
paseo plugin install (Join-Path (Get-Location).Path "committee-plugin")
```

```bash
# Bash
paseo plugin install "$PWD/committee-plugin"
```

Check that `paseo plugin ls` reports `committee-plugin` as `running`.

Open the Committee and Orchestration pages in Paseo and fill in the seat and role cards. Select
each provider, model, reasoning level, and permission mode from the choices reported by Paseo.
On a new provider selection, the permission mode defaults to Codex `full-access` or Claude
`bypassPermissions` when offered; existing saved modes are kept until you change them.
Set C1 and C2, Finder, Implementer, Reviewer, Cross-review, Arbiter, and Orchestrator before
starting a full loop. The cards write local `~/.committee/seats.json`, `roles.json`, and `loop.json`.
Without the plugin, create those files from the examples in
`machinery/committee/config/` and edit them for your providers.

The plugin runs from this checkout. After updating its source, run
`npm run typecheck --prefix committee-plugin` and `paseo plugin reload committee-plugin`.
For runner updates, run the test suite and then `node machinery/install.mjs` to copy the changes.

## Modules and local state

| Module          | Installed skills                      | Local settings                          |
| --------------- | ------------------------------------- | --------------------------------------- |
| `committee`     | `committee`, `committee-member`       | `seats.json`                            |
| `orchestration` | `orchestration`, `orchestration-role` | `roles.json`                            |
| `loop`          | Both modules plus `arbiter-loop`      | `seats.json`, `roles.json`, `loop.json` |

The shared transport library is installed with every module. Tests are copied into
`~/.committee/tests` for the complete `loop` installation; the repository test suite works for
every installation. The plugin is optional and is installed separately so Paseo's plugin switch
and trust decision stay with each user.

Committee installs `grill-me` and `grilling` from
[Matt Pocock's skills](https://github.com/mattpocock/skills). Every module installs
[`i-have-adhd`](https://github.com/ayghri/i-have-adhd) and six standalone skills from
[`Ponytail`](https://github.com/DietrichGebert/ponytail): `ponytail`, `ponytail-review`,
`ponytail-audit`, `ponytail-debt`, `ponytail-gain`, and `ponytail-help`. These are pinned in
`skills-lock.json` with their MIT licenses. The Committee, Orchestration, and Start tabs have
separate switches, off by default, saved locally in `~/.committee/loop.json`. Committee offers
Grill-me and i-have-adhd; Orchestration offers Ponytail and i-have-adhd; Start offers all three.
Grill-me runs only with a Committee Arbiter, before its first judgement. When enabled for a loop
that begins with Committee, the Start tab opens an attended Arbiter agent for the interview; after
the user confirms it, the chain continues unattended. A loop started from a plan skips the
interview because it has no opening Committee judgement. Orchestrators and later Committee
judgements never ask questions.
i-have-adhd changes only the user-facing Arbiter and Orchestrator responses. Ponytail guides only
Implementers' code decisions, including Implementers in an Arbiter Loop; it does not shape replies.
Committee C1/C2, Orchestration Finder, and Reviewers receive neither skill. Direct CLI launches
that begin with a Committee judgement and have Grill-me enabled must finish an attended interview
first and pass `--preflight-complete`; otherwise the driver refuses to start.

The Ponytail switch applies the base `ponytail` skill to Implementers. When explicitly asked, a
Committee Arbiter or Orchestration Orchestrator can use `ponytail-review` (current changes),
`ponytail-audit` (whole repository), `ponytail-debt` (`ponytail:` comment ledger), or
`ponytail-gain` (published benchmark card); `ponytail-help` lists them. These named, one-shot
skills do not turn on the base skill. There is no separate `ponytail-refactor` skill;
refactoring is a use case for base Ponytail. Setup installs skill files only, without upstream
plugin hooks or auto-update. The included `ponytail-help` card is adapted to this setup;
`skills-lock.json` records both its upstream and local hashes.

Paseo Remote Control belongs to each machine's own daemon. This repository does not contain
pairing keys or connected-host settings, and its installer does not copy `~/.paseo` from another
machine. Pair another device only through that machine's Paseo UI; do not share a pairing link or
copy a Paseo home directory as part of Arbiter setup.
An explicitly configured `PASEO_HOST` can still target another host; clear it when setting up a
separate local machine.

`--export-configs` and `--sync-configs` are for private migration between machines. Their JSON
files in `machinery/committee/config/operator/` are gitignored. Do not publish Codex auth files,
Paseo config files, or your live operator settings. See [MIGRATE.md](MIGRATE.md) for moving an
existing installation and [DEPLOY.md](DEPLOY.md) for updating live runner copies.

## Optional long context for Codex

Each Codex login has its own `config.toml` in its `CODEX_HOME`. For a model with a documented
1,050,000-token context window, such as [GPT-6 Sol](https://developers.openai.com/api/docs/models/gpt-6-sol)
or [GPT-5.6 Luna](https://developers.openai.com/api/docs/models/gpt-5.6-luna), you can opt in to
the full window in that login's config:

```toml
model_context_window = 1050000
model_auto_compact_token_limit = 900000
```

Apply this to each Codex home you actually use. Check the selected model's documented limit first;
do not put a single window value into a shared template for every user and model. API requests over
272,000 input tokens can cost more, as the [GPT-5.6 Luna model page](https://developers.openai.com/api/docs/models/gpt-5.6-luna)
notes.
