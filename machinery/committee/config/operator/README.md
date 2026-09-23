# Operator settings

This directory holds optional, machine-specific copies of `seats.json`, `roles.json`, and
`loop.json`. The JSON files are gitignored. They can name different accounts, models, and billing
choices on each machine, so do not commit them to a repository shared with other users.

They move only through two explicit switches, never through a plain `install.mjs`:

```text
node machinery/install.mjs --export-configs   # live ~/.committee → local, ignored copies here
node machinery/install.mjs --sync-configs     # these copies → live, old files backed up
```

If you transfer these files privately, first check that provider IDs mean the same thing on both
machines. `codex-sub` can be an API-key login on one machine and a ChatGPT login on another.
Inspect only `auth_mode` in each `<CODEX_HOME>/auth.json`; never copy the auth file itself.
