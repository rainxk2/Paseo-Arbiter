# Deploying the machinery

This repository is the canonical source for the committee/orchestration/arbiter-loop machinery.
The running system reads the **live paths** below, not this repo — a change here does nothing
until it is copied out. It was assembled 2026-08-25 from the live copies, which were verified
identical (md5) across all mirrors at that moment, apart from the gap noted below the table.

## Map: repo → live

| Repo path                                                                                                                                   | Live path(s)                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `machinery/committee/lib/*.mjs` (all four: transport plus `fast-launch-entry.mjs`, `paseo-fast-launch.mjs`, and `fast-launch-protocol.mjs`) | `~/.committee/lib/*.mjs` (transport plus the three fast-launch files)                                                                                          |
| `machinery/committee/tests/**`                                                                                                              | `~/.committee/tests/**`                                                                                                                                        |
| `machinery/committee/config/{seats,roles,loop}.json` (+ `.example`, `.expensive` variants)                                                  | Seeded under `~/.committee/` only when absent, unless `--no-configs` is set, which installs only the `.example` variants; existing live settings are preserved |
| `machinery/skills/<name>/**`                                                                                                                | `~/.claude/skills/<name>/**`, `~/.codex/skills/<name>/**`, `~/.agents/skills/<name>/**` — **all three mirrors**                                                |

Deployment must install every selected skill to **all three** mirrors, creating any missing skill
directory. (`~/.agents/skills/committee-member/` was absent at assembly on 2026-08-25; it has
existed and stayed in sync since, so its absence is no longer the expected state — a missing
mirror directory today means something deleted it.)

Not in this repo, on purpose: `~/.committee/pins/`, `~/.committee/spawn-marks/`,
`~/.committee/problems/` (runtime state), and `committee-plugin/node_modules/`.

## Plugin deploy

`~/.paseo/config.json` registers `committee-plugin` as an enabled directory plugin at
`<repository>/committee-plugin`. Paseo runs that directory directly, so merging
plugin changes to main is the deploy; there is no copy step.

`committee-plugin/paseo-plugin.json` contains only the plugin id, and
`committee-plugin/paseo-plugin.d.ts` defines plugin contributions but no file-watching or hot-reload
hook. The running app does not pick up changed plugin files automatically. After the merge, a human
deployment operator must reload the plugin with `paseo plugin reload committee-plugin`; the installed
CLI describes this as "reload a local plugin". This is a plugin-scoped reload, not a daemon restart,
and the autonomous runners must not perform the reload or restart the daemon. The operator-invoked
`machinery/setup.mjs` runs the checks first, then installs or reloads this plugin as part of setup.

## The script

`node machinery/install.mjs` installs all modules in the order the rules below require — library,
skills, then tests — and md5-verifies each copy. `--modules committee`, `--modules orchestration`,
or `--modules loop` selects a subset; loop includes both dependencies. Partial installs omit the
deployed full-suite tests, which can still run from the repository. `--no-configs` skips settings
entirely so a new user can configure their own accounts through the plugin. `--check` reports
without writing. See [README.md](README.md) for first-time setup and MIGRATE.md for a private move.

## Rules

- **Deploy is a copy, verified by md5.** After copying, every live mirror of a file must hash
  identical to the repo copy. A partial sync is worse than none — the mirrors disagreeing is a
  bug class of its own.
- **Never overwrite the config row by default.** `~/.committee/{seats,roles,loop}.json` are the
  operator's live settings, edited through the plugin's settings cards, and they diverge from the tracked copies on
  purpose — which provider carries which seat, which slots run fast, which model arbitrates are
  operating decisions, not code. A deploy that "syncs the map" would silently revert them: measured
  on 2026-08-27, it would have flipped the cross-review back to a provider that the runner refused
  at that time (`no_independent_provider`); the current runner permits same-provider Cross-review.
  It also would have re-enabled fast on Claude slots the account cannot pay for, and
  undone the arbiter's thinking level. The tracked copies exist so the repo records a working
  default and the `.example`/`.expensive` variants; they flow live only on a fresh machine that has
  no `~/.committee` yet, unless `--no-configs` was selected, and even then file-by-file, never over
  an existing file. The md5 rule
  above deliberately does not apply to this row: these files are _expected_ to differ.
- **`~/.committee/limits.json` is operator state and is not part of that row.** It is the memory
  brake's optional override file — `{"memory": {"minFreeMb": 3072, "minFreePct": 15, "reserveMb":
{"claude": 768, "codex": 512}, "enabled": true}}` — and **absent is the intended normal state**,
  because the defaults compiled into the transport are themselves the guard. Nothing seeds it, no
  deploy writes it, and `install.mjs` does not know about it. It is a separate file rather than a
  key in the config row because memory is one machine-level fact shared by all three runners, and
  because it answers a different question from the row: the row says who runs, this says what the
  machine can carry. It is also the surface that takes effect on a _running_ machine — a runner is
  a grandchild of the Paseo daemon and inherits the environment the daemon started with, so the
  `COMMITTEE_*` variables reach a hand-run runner but not one the daemon spawned, and the machinery
  may never restart the daemon.

  The optional **operator folder**, `machinery/committee/config/operator/`, is gitignored for JSON
  files. `node machinery/install.mjs --export-configs` copies this machine's live settings there;
  `node machinery/install.mjs --sync-configs` restores them after backing up the old live files under
  `~/.committee/config-backup/`. Transfer these files privately only after checking that provider
  IDs refer to the same account types on both machines. A plain install never overwrites live settings.

- **Deploy skills before tests.** The new tests exercise functions lifted out of the new runners;
  run against an old runner they crash rather than fail (`lift(...)` finds nothing and throws), so
  a tests-first partial deploy leaves the live gate red and unreadable. Skills-first is the safe
  window: the old tests pass against the new runners, undercounting checks but green. Verified both
  orders by simulation before this rule was written.
- **Deploy the library before the skill mirrors.** Copy and md5-verify all four files under
  `machinery/committee/lib/` (the transport and fast-launch bridge) before syncing any
  `machinery/skills/**` mirror. Every runner destructures `assertFastMode` from the shared transport
  at module load — and the seat runner and loop driver now also destructure `assertMaxRounds` — so a
  stale transport leaves them `undefined` rather than failing the import: the runner then dies with
  `TypeError: assertFastMode is not a function` (or `assertMaxRounds`) at its first config check,
  fast or ordinary. When a seat pin already exists, the committee runner catches that TypeError and
  reports it as `pin_unreadable`, so a mis-ordered deploy can masquerade as a corrupted pin. The
  existing partial-sync rule applies: disagreeing live files are worse than no deploy.
- **Sync skills from t002 or newer.** `machinery/skills/**` deploys to all three mirrors and now
  carries the daemon-safety rule added in t002. Deploying skills from a commit older than t002's
  merge would erase that rule; verify by md5 after copying to catch a partial or stale sync.
- **Deploy last.** The machinery being deployed is usually the machinery currently running the
  chain that changed it. Replace live files only after every other task's review has passed, so
  no role is mid-flight on a runner that changes under it.
- **Never edit a live path directly.** Change the repo, review, merge, then deploy. A live edit
  makes the repo lie about what is running.
