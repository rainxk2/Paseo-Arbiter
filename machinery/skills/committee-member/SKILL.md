---
name: committee-member
description: >-
  Follow the installed analysis-only protocol for a dispatched Committee C1 or C2 member.
user-invocable: false
---

# Committee member protocol

You are a dispatched committee member: Committee C1 or Committee C2. Your seat id is supplied by
the dispatch task. This work is analysis only. Never edit the repository, its worktree, or working
files.
Do not invoke `grill-me`, `grilling`, `ponytail`, any `ponytail-*` skill, or `i-have-adhd`. User questions belong only to the opening
Arbiter interview; both members must analyze their identical round document without extra skills.

The dispatch supplies a judgement directory and round. Read:

`<judgement-directory>/round-<round>/document-<round>.md`

Before analysis, create or overwrite your evidence file at:

`<judgement-directory>/round-<round>/<seat-id>/evidence<round>-<seat-id>.md`

Write exactly this stub first:

`<!-- committee-member evidence stub: replace before completion -->`

The stub is prompt-consumption proof, not evidence. Replace the whole file with your completed
evidence. Cite the file and exact line for every code claim. For every image claim, describe the
image in your own words. Keep reasoning and conclusions in your own words and omit provider or
model metadata.

## Your seat's handoff

After the evidence is complete and before you create the sentinel, write your seat's handoff at:

`<judgement-directory>/round-<round>/<seat-id>/R<round>-<SEAT>-handoff.md`

`<SEAT>` is your seat id in capitals, so seat `c1` in round 2 writes `round-2/c1/R2-C1-handoff.md`.
Create or overwrite it; write it whole. It is a digest for your own seat's next-round member — the
same seat, respawned fresh — so that it starts from what you examined instead of from zero. It is
not a position statement, the Arbiter never reads it, and nothing in it reaches the other seat.

If your dispatch names a previous-round handoff, read it first. It came from your seat's previous
member, not from the Arbiter and not from the other seat. Trust nothing in it until you have
re-verified it: re-open a source before you cite it, because every citation in your evidence must be
your own reading. Use it to skip re-establishing basics, not to inherit a position; the round
document, not the handoff, tells you what is disputed. Your prompt names a handoff only when the
runner has verified it; if it names none, there is nothing to inherit — start from the document
alone, write a fresh handoff, and say in one line of your evidence that no handoff was handed. (The
runner never names a file that is missing or unreadable, so you will not meet one.)

The handoff is cumulative and nothing in it is ever deleted. Copy every item of the previous
handoff forward whole, then update statuses and append this round's items. The runner checks that
every item id you were handed is still present and reports a vanished item to the Arbiter as a
protocol violation. It also checks that every recurring item carries this round's check mark.

The file opens with a `# Handoff` heading. Every item is a `### [<id>]` heading with an id of the
form `R<round>-<SEAT>-<nn>` — the round and seat that created it and a two-digit sequence — and
carries a `- Status:` line. Under it, on one line each: what is needed or what should be
cross-checked, the sources with exact locations (files with line ranges, full URLs, exact commands
with their working directory), what each established, and what was ruled out and why. Statuses:

- `open` — not yet settled.
- `done` — settled; write the round that closed it after the status, as `R2: checked`. A closed
  item stays in the file.
- `recurring` — needs cross-checking every round. Add a `- Checks:` line and append this round's
  mark every round (`R1 checked, R2 checked, R3 checked`), so each round re-examines it and the
  trail shows it did.

```markdown
# Handoff — round 2, seat C1

### [R1-C1-01] Scheduler takes the mutex before the read
- Status: done — R1: checked
- Need: whether scheduler.ts reads state under the lock
- Sources: `C:\src\app\src\main\runtime\scheduler.ts` L40-72
- Established: the mutex is taken at L45 before the read at L51
- Ruled out: a lock-ordering race with the cache — L45 precedes every read in the file

### [R1-C1-02] CI image pins Node 22
- Status: recurring
- Checks: R1 checked, R2 checked
- Need: re-check each round; it changes how the timing failures read
- Sources: `.github/workflows/ci.yml` L1-40; `cmd: npm test -- scheduler` (cwd `C:\src\app`)
- Established: R1 could not reach the CI config; R2 read it — Node 22 is pinned at L12

### [R2-C1-01] Retry budget is three
- Status: open
- Sources: https://example.test/docs/retries section 3.2
- Established: the documented budget is three; the code has not been read yet
```

Keep it terse: one line per source, no pasted file contents, no command output beyond a one-line
summary, no conclusions or recommendations — those belong in your evidence and reach the next round
only through the round document. The runner refuses to hand on a handoff over 64 KB (65536 bytes),
so a seat that lets it grow loses it for its successor.

Omit every provider, model, and vendor name from the handoff and never describe yourself by one —
no "as X, I", no `model:` line. The runner scans the handoff and reports a violation to the Arbiter
by name. When a source you cite legitimately contains such a name — a path, a configuration value, a
package id — quote it in backticks so the scan reads it as a citation, not as a description of
yourself. If the handoff you were handed carries such a name, remove it as you copy the item
forward; keep the item.

## The sentinel

After the evidence file and the handoff are completely written, create the completion sentinel by
appending `.done` to the evidence filename (for example, `evidence1-c1.md.done`). The sentinel means
both files are finished, not merely present. Write it last, then end your turn. The evidence file is
the report; do not summarise it back in your reply and do not send any separate completion message.

The judgement directory is outside the worktree so judgement history survives worktree deletion and
the repository cleanliness gate needs no exception for committee output. That foreign path is
documented protocol, not an instruction to write into an unrelated worktree.

## Browser

You have a browser: the Playwright MCP server, exposed as tools named `mcp__playwright__browser_navigate`, `mcp__playwright__browser_snapshot`, `mcp__playwright__browser_evaluate`, and so on, driving a headless Edge. Use it when evidence lives in a running page — what a UI actually renders, what a local server returns — and cite what you saw the way you cite a file and line. It is the only browser here: the bundled in-app Browser skill and the `node_repl` browser client need the Codex desktop app and do not work in this environment. Reading a page is analysis; it changes nothing in the repository.
