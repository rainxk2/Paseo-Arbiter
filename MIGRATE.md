# Moving the machinery to another machine

Four layers move: the repository (canonical source), the live mirrors the runners execute from,
the operator's configs, and the plugin registration in Paseo. The first is a copy, the second is
`machinery/install.mjs`, the third is a deliberate choice, the fourth touches Paseo and is done by
hand. Nothing here runs an agent.

## 0. Before anything: Paseo and the provider CLIs on the target

- **Paseo**: the machinery is verified on 0.5.1 and 0.6.1. Update the target to 0.6.1 *first*, while
  nothing is running — the 0.6.1 auto-update stops the daemon and restarts the app repeatedly, which
  on the source machine killed a live daemon three times. Then, if you want the target pinned like
  the source, rename `%LOCALAPPDATA%\Programs\Paseo\resources\app-update.yml` to
  `app-update.yml.disabled-by-operator`. A check failure is logged and ignored; there is no config
  switch (`autoUpdatesChannel` only picks a channel).
- **Provider CLIs**: `claude` (Claude Code) and `codex` must be installed **and logged in** on the
  target, and `paseo daemon status` must list both under Providers. The source runs Claude Code
  2.1.259 and codex-cli 0.153.3. If a newer Claude model is missing, the cause is the CLI version
  (`claude update`), not Paseo.
- **Node**: any current Node (the source runs 24). The installer and tests are plain Node.

## 1. Repository

There is no remote. Move it as a bundle (one file, no `node_modules`):

```text
source:  git bundle create Arbiter.bundle --all          (run inside Documents\Arbiter)
target:  git clone Arbiter.bundle C:\Users\<you>\Documents\Arbiter
```

Any absolute path is fine, but keep it out of a Paseo-managed worktree. Then, in the clone:

```text
cd committee-plugin && npm install && npm run typecheck
```

## 2. Live mirrors

```text
node machinery/install.mjs --check      # what would change; writes nothing
node machinery/install.mjs              # library → skills (all three mirrors) → tests, md5-verified
```

The installer follows DEPLOY.md's ordering rules and seeds `~/.committee/{seats,roles,loop}.json`
from the tracked copies **only where a file is absent**. It never overwrites a config that exists.

## 3. Configs — a choice, not a copy

The tracked `seats.json`/`roles.json`/`loop.json` are working defaults (Claude Opus 5 and Codex
seats, no fast, cap 3). The source machine's live files differ from them on purpose: which provider
holds which seat and cross-review, which slots run fast, the arbiter/orchestrator model, the round
cap. To carry those over:

```text
source:  node machinery/install.mjs --export-configs      # live → machinery/committee/config/operator/
         git add -A && git commit -m "settings" && git push
target:  git pull --ff-only
         node machinery/install.mjs --sync-configs        # deploy, then operator/ → live (old files backed up)
```

`--export-configs` deploys nothing and `--sync-configs` is the only switch that overwrites live
settings; a plain `install.mjs` never does. Every replaced file is kept under
`~/.committee/config-backup/<timestamp>/`. (A one-off import from a loose folder still works with
`--with-configs <dir>`, and `--force-configs` to replace existing files.)

Check three things before reusing the source's configs on a different account:

- **fast on a Claude slot** costs nothing extra but does nothing either unless the account has usage
  credits — the service serves `standard` silently (verified from `service_tier` in the
  transcript). Codex fast is real and billed by OpenAI at 2x.
- **`codex-sub`** is a second Codex login with its own `CODEX_HOME` — and what that login *is*
  differs per machine: on one it is the ChatGPT-subscription account and on another the API-key
  account, while the Paseo label says whichever the operator typed. Never trust the name; read
  `auth_mode` in `<CODEX_HOME>/auth.json` (never the token beside it). Codex also reads its skills
  from `<CODEX_HOME>/skills`, so `install.mjs` mirrors every `CODEX_HOME` Paseo declares that
  exists on the machine. The profile exists only if the target's `~/.paseo/config.json`
  declares it with a `CODEX_HOME` that is logged in. A `roles.json` naming it fails on a machine
  without it.
- **`additionalModels`** (e.g. `claude-fable-5-1`) likewise live in the target's Paseo config, not in
  the machinery.

## 4. Plugin registration (touches Paseo — by hand)

In `~/.paseo/config.json` on the target:

```json
"pluginsEnabled": true,
"plugins": {
  "committee-plugin": { "source": "directory", "path": "C:\\Users\\<you>\\Documents\\Arbiter\\committee-plugin", "enabled": true }
}
```

Then `paseo reload --json` and `paseo plugin ls` — it must say `running`. If it says `failed`, read
`paseo plugin logs committee-plugin`: the two failures seen so far were a missing `npm install` and
an RPC name Paseo would not load (a capital letter; the suite now pins every name).

## 5. Gate, then one real launch

```text
node %USERPROFILE%\.committee\tests\run-all.mjs
```

Five suites; "plugin settings" prints SKIP in the deployed layout and that is correct (the plugin
runs from the repository, whose suite you ran in step 1). Then prove the installed Paseo with one
throwaway launch through the bridge — non-fast, a one-word prompt, deleted afterwards — as DEPLOY.md
describes; the bridge loads Paseo's internals, so a version you have not launched on is a version
you have not verified.

## What not to move

`~/.committee/pins/`, `spawn-marks/`, `problems/` are runtime state of the source machine. Judgement
and run directories under `Documents/Committee/` and `Documents/Orchestration/` are history; copy
them if you want the record, they are not needed to run. `committee-plugin/node_modules` is
rebuilt by `npm install`.
