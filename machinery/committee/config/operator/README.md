# Operator settings

The operator's real `seats.json`, `roles.json`, and `loop.json` — which provider holds which seat
and cross-review, which slots run fast, which model arbitrates, the round cap. Unlike the defaults
one directory up, these are meant to be *the same on every machine* and to travel with the repository.

They move only through two explicit switches, never through a plain `install.mjs`:

```text
node machinery/install.mjs --export-configs   # this machine's live ~/.committee → here; then commit + push
node machinery/install.mjs --sync-configs     # git pull first; deploys, then here → live, old files backed up
```

Precondition: the provider ids must mean the same thing on every machine. `codex-sub` on one
machine being an API-key login and on another a subscription login would silently move billing when
these files are synced — check `auth_mode` in each `<CODEX_HOME>/auth.json` before the first sync.

Empty until the first `--export-configs`. Which machine exports first decides the shared baseline;
after that, whoever changes a setting in the plugin exports and pushes, and the others sync.
