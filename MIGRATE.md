# Moving an existing installation

For a fresh installation, use [README.md](README.md). A migration also carries your local
`~/.committee` settings. The repository, installed skill copies, settings, and Paseo plugin
registration are separate layers; none of these steps starts an agent.

## 0. Prerequisites on the target

- Install Paseo and the provider CLIs you intend to use; sign in to each provider on this machine.
  `paseo provider ls` must report them ready before a launch.
- Install a current Node.js. The installer and tests are plain Node scripts.

## 1. Repository

Clone your GitHub repository on the target. Keep the checkout outside a Paseo-managed worktree:

```text
git clone <your GitHub URL> Arbiter
cd Arbiter
```

Then install the plugin's development dependencies:

```text
npm ci --prefix committee-plugin
npm run typecheck --prefix committee-plugin
```

## 2. Live mirrors

```text
node machinery/install.mjs --check --modules loop --no-configs
node machinery/install.mjs --modules loop --no-configs
```

The installer follows DEPLOY.md's ordering rules. `--no-configs` leaves any target settings
untouched, including when the machine has no settings yet.

## 3. Settings — private transfer

The source machine's live `seats.json`, `roles.json`, and `loop.json` decide which account pays for
each role. For a new user, configure them in the plugin instead of copying someone else's choices.
To move your own settings, export on the source and transfer the ignored JSON files privately:

```text
source:  node machinery/install.mjs --export-configs
         transfer machinery/committee/config/operator/*.json privately
target:  place those JSON files in machinery/committee/config/operator/
         node machinery/install.mjs --sync-configs
```

The operator JSON files are gitignored. `--export-configs` deploys nothing; `--sync-configs` backs
up replaced settings under `~/.committee/config-backup/<timestamp>/`. A one-off import from a
different directory still works with `--with-configs <dir>` and `--force-configs`.

Check these before reusing the source's configs on a different account:

- **Custom Codex profiles** may use another `CODEX_HOME`. A profile's ID or label does not prove
  whether it is an API-key or ChatGPT login; check only `auth_mode` in that home's `auth.json`,
  never the token beside it. Codex reads skills from `<CODEX_HOME>/skills`, so the installer mirrors
  declared homes under the user's home directory. A role naming a profile that is absent or not
  logged in on the target will fail to launch.
- **`additionalModels`** (e.g. `claude-fable-5-1`) likewise live in the target's Paseo config, not in
  the machinery.

## 4. Plugin registration

Enable plugins in Paseo Settings → Plugins, then install the checkout's `committee-plugin` directory
using its absolute path: `paseo plugin install <absolute path>/committee-plugin`. Verify with
`paseo plugin ls`; it must say `running`. If it says `failed`, inspect
`paseo plugin logs committee-plugin`.

## 5. Gate, then one real launch

```text
node machinery/committee/tests/run-all.mjs
```

The source suite covers the plugin settings as well as the runners. Then prove the installed Paseo with one
throwaway launch through the bridge — non-fast, a one-word prompt, deleted afterwards — as DEPLOY.md
describes; the bridge loads Paseo's internals, so a version you have not launched on is a version
you have not verified.

## What not to move

Share the repository and its installer with other users. Each computer generates its own Paseo
identity on first launch. Keep `~/.paseo/` and Paseo's desktop client data on their original machine;
they include pairing identity, remembered connections, configuration, and conversations. Never
bundle `server-id`, `daemon-keypair.json`, or `cli-client-id` with the source or an installer.

Installing or updating Arbiter preserves an existing Paseo identity. If you already copied a
Paseo home, reinstalling Arbiter will keep those copied files too. If the same phone connection
switches between two computers, compare **Settings → your host → Overview → Full status** on
each computer: hostname and server ID identify the host you are viewing. For matching server
IDs, also compare the public key in `daemon-keypair.json` privately; do not share its secret key.
Stop ongoing work before repairing that computer's identity and pair the phone again afterwards.
Clear an explicitly configured `PASEO_HOST` when setting up a separate local machine.

`~/.committee/pins/`, `spawn-marks/`, `problems/` are runtime state of the source machine. Judgement
and run directories under `Documents/Committee/` and `Documents/Orchestration/` are history; copy
them if you want the record, they are not needed to run. `committee-plugin/node_modules` is
rebuilt by `npm ci --prefix committee-plugin`.
