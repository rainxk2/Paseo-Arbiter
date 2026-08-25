# Deploying the machinery

This repository is the canonical source for the committee/orchestration/arbiter-loop machinery.
The running system reads the **live paths** below, not this repo — a change here does nothing
until it is copied out. It was assembled 2026-08-25 from the live copies, which were verified
identical (md5) across all mirrors at that moment; deployment must install every skill to **all three** mirrors.

## Map: repo → live

| Repo path | Live path(s) |
| --------- | ------------ |
| `machinery/committee/lib/paseo-transport.mjs` | `~/.committee/lib/paseo-transport.mjs` (single copy, imported by absolute path) |
| `machinery/committee/tests/**` | `~/.committee/tests/**` |
| `machinery/committee/config/{seats,roles,loop}.json` (+ `.example`, `.expensive` variants) | `~/.committee/{seats,roles,loop}.json` etc. |
| `machinery/skills/<name>/**` | `~/.claude/skills/<name>/**`, `~/.codex/skills/<name>/**`, `~/.agents/skills/<name>/**` — **all three mirrors** |

Deployment must install every skill to **all three** mirrors. If
`~/.agents/skills/committee-member/` is absent, deployment must create it (it was absent at
assembly).

Not in this repo, on purpose: `~/.committee/pins/`, `~/.committee/spawn-marks/`,
`~/.committee/problems/` (runtime state), and `committee-plugin/node_modules/`.

## Rules

- **Deploy is a copy, verified by md5.** After copying, every live mirror of a file must hash
  identical to the repo copy. A partial sync is worse than none — the mirrors disagreeing is a
  bug class of its own.
- **Deploy last.** The machinery being deployed is usually the machinery currently running the
  chain that changed it. Replace live files only after every other task's review has passed, so
  no role is mid-flight on a runner that changes under it.
- **Never edit a live path directly.** Change the repo, review, merge, then deploy. A live edit
  makes the repo lie about what is running.
