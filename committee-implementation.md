# Committee — implementation notes

[한국어판](committee-implementation.ko.md)

What committee does, what it must guarantee, and what a week of running it on Orca taught us.
Written for the rewrite: nothing here depends on Orca. Every rule below was either verified in a
live run or is the fix for something that broke in one.

## What it is

A judgement on one question by two independent members and one arbiter.

```
question + evidence
      │
      ▼
 ┌─────────┐   ┌─────────┐
 │ C1  R1  │   │ C2  R1  │     blind: neither sees the other
 └────┬────┘   └────┬────┘
      └──────┬──────┘
             ▼
         arbiter reads both
             │
   converged? ──yes──► verdict
             │
            no
             ▼
 ┌─────────┐   ┌─────────┐
 │ C1  R2  │   │ C2  R2  │     each sees the OTHER's R1 wording, copied verbatim
 └────┬────┘   └────┬────┘
      └──────┬──────┘
             ▼
   anyone moved? ──no──► verdict-handoff (disagreement preserved)
             │
            yes
             ▼
         R3 … Rcap: narrowing questions only, each opened only on movement
             ▼
         verdict | verdict-handoff | error
```

`maxRounds` rounds maximum — 3 to 10, default 3, set in the seat file, frozen per judgement in the
pin, and refused above the cap by the seat runner as `round_above_cap`. The arbiter never substitutes for a member. The judgement is analysis
only: no member edits the repository, ever.

## Roles

| Role    | Lives for        | Knows                                              |
| ------- | ---------------- | -------------------------------------------------- |
| Arbiter | whole judgement  | the question, the evidence, both evidence files per round. NOT which model sits in which seat. |
| C1 / C2 | one round each   | the round document, the evidence, its own earlier file as a document. In R2+, the other member's exact words. NOT the other member's identity or file path. |

Members are fresh per round. A member that carries conversation across rounds folds to social
pressure or defends what it already said; a fresh one reading files does neither. Verified: four
real judgements, members re-read their own R1 file and still moved when the evidence warranted.

## The one invariant everything else serves

**Both members receive byte-identical input in a round.** Decorrelation is only real if the only
difference between C1 and C2 is the model. So:

- One round document per round. `<your-id>` substitution is the only per-seat variation, and it
  resolves to `c1`/`c2` — never to a model name.
- Evidence is a manifest of `path sha256`, verified before each round and at close. Same bytes or
  the round does not start.
- R2 carries the counterpart's R1 text **copied into the document**, not a path to their file.
  The copy is re-verified against the source after writing. A member with a path to the other's
  file can read more than the excerpt; a member with an excerpt cannot.

Verified: `document-2.md` contained zero member path segments across six live judgements.

## Seats

```json
{ "c1": { "provider": "claude", "model": "sonnet", "effort": "high" },
  "c2": { "provider": "codex",  "model": "gpt-5.6-luna", "effort": "high" } }
```

- `provider` required. `model`, `effort` optional; omitting model uses the account default.
- Same provider in both seats is allowed. It reduces decorrelation; it does not break anything.
  Verified: luna+luna and sonnet+sonnet both ran clean, evidence structurally independent, no
  cross-reads.
- The arbiter does not read this file. Seat composition is **pinned** at first spawn into a record
  kept **beside the seat config, not in the judgement directory** — an arbiter diagnosing a failed
  launch reads the judgement directory, and a pin stored there leaked composition twice before it
  moved.
- Composition is disclosed into the terminal file after the verdict is written, by the script,
  never by the arbiter.

## Rounds

**R1.** Both members, concurrently. Each writes `round-1/<seat>/evidence1-<seat>.md`. Cite file
and line for every code claim; describe images in own words. No provider or model metadata in the
file.

**Convergence check.** Arbiter reads both. Converged means same conclusion for compatible reasons,
not identical text. If converged → verdict, status `converged`. If the disagreement is verbal only
→ verdict, status `no-real-disagreement`.

**R2.** Opens only on a real split. The document states what is settled ("not in dispute, do not
re-argue") and the one open question, then quotes each member's relevant R1 text for the other.
A member may hold or move; a move must cite what moved it.

**Movement rule.** Each round after R2 opens only if the previous round contained something new —
a file, symbol, line, log, test result, diff, or evidence fingerprint not cited before. Re-asserting
with new words is not movement. The arbiter judges this; in the rewrite it should be mechanical
(diff of cited fingerprints), not prose. A disagreement about how to build something, where both
options work, is not re-rounded at all: the arbiter settles it by modularity, then simplicity, and
the verdict says which rule decided.

**R3 to the cap.** Narrowing only. Three questions: what is the minimal remaining disagreement,
what does each side predict, what observation would settle it. No new positions. Each member also
leaves its own seat a cumulative handoff of what it examined, which the runner hands only to that
seat's next member; the arbiter never reads it.

**Close.** Exactly one terminal file.

| File                 | Status                 | Meaning                                          |
| -------------------- | ---------------------- | ------------------------------------------------ |
| `jNNN-verdict.md`    | `converged`            | one answer, implement it                         |
| `jNNN-verdict.md`    | `no-real-disagreement` | split was verbal                                 |
| `jNNN-verdict.md`    | `conditional`          | answer holds; one point depends on user intent   |
| `jNNN-verdict-handoff.md` | `needs-evidence`  | predictions differ and a check would settle it   |
| `jNNN-error.md`      | `failed-procedural`    | machinery failed; no judgement                   |
| `jNNN-error.md`      | `stopped`              | a human ended it; nothing failed                 |

Plus `jNNN-retracted.md`: a record, not an outcome. Written when evidence arrives after an error
file was already produced. Header says it was withdrawn and names the superseding file; original
text kept below. Judgement still has exactly one terminal file. (Happened once: the arbiter wrote
an error two minutes after c2's evidence had landed, because its last directory listing predated
the write. Rule now: re-check submissions immediately before writing any error.)

## Member delivery — what broke and what holds

Everything in this section is Orca-specific pain that the rewrite avoids by not using a TUI. It
is recorded so the rewrite does not rediscover it by accident.

- **Never infer "prompt delivered" from screen text.** Codex leaves `[Pasted Content N chars]` in
  the scrollback after it has submitted → healthy member fenced as failed. Claude renders no marker
  → unsent prompt passes as submitted. Both happened live. Only an observed reaction (new bytes in
  response to the submit) is evidence, and even that is weak.
- **Never let a worker's first required action be "echo this token back."** A safety-trained
  member reads it as a compliance primer, declines, and the launcher then fences a member that was
  working. Happened in three runs. Proof of receipt must be something the member does as part of
  the task — the evidence stub was the replacement — or better, a transport that does not need it.
- **"Dispatch failed" is not liveness.** Before any restart, look at the filesystem: a seat with a
  sealed evidence file is finished, whatever the launcher said. A relaunch that does not check
  destroyed a finished file once.
- **Restart is one action followed by a fresh look. Never a timer.** "Three restarts, five minutes
  apart" was read by the arbiter as a background schedule; it fired against a seat that was alive
  and working.
- **A member must be able to verify where its instructions came from.** A pasted protocol was
  refused as prompt injection; the same protocol as an installed skill the member could open was
  accepted. Provenance, not wording.
- **CLIs that share a home cannot boot concurrently.** Two Codex processes in the same second
  corrupted the shared sqlite; two agy processes refreshing the same OAuth home at once
  invalidated the login. Stagger or isolate homes.

**For the rewrite:** drive members as processes — `claude -p`, `codex exec`, `agy -p` — with the
prompt on stdin and the answer as JSON against a schema. None of the above exists in that model.
The old Arbiter MVP (`arbiter-old/src-tauri/src/adapters.rs`) already did this and its schema
contracts (`schemas.rs`) are worth reading before writing new ones.

## What is proven, what is not

**Superseded in part, 2026-08-22.** Committee no longer runs on Orca. It runs on Paseo, driving
`claude` and `codex` as headless agents, and the transport section above is retained only as the
record of what the rewrite had to avoid. See `loop-architecture.md` for the current shape.

Proven on Paseo (judgements 001 and 002, claude/opus-5 + codex/luna, both at effort high):

- concurrent blind R1; verbatim R2 excerpts verified against source; **a member moving position in
  R2 and naming what moved it**; a converged verdict; seat blinding held from dispatch through
  disclosure, with no provider or model in any evidence file.
- **The manifest gate fired for real.** j001 was stopped as `failed-procedural` because the arbiter
  had edited a file that was under judgement. The rule was not exercised by a test — it caught an
  actual violation and cost a judgement, which is what it is for.
- Failure paths: relaunch of a sealed seat refused; double disclosure refused; disclosure refused
  with no terminal file and with two.
- The committee found two defects in its own transport and both were fixed from its verdict.

Proven earlier on Orca and still true of the design (not of the transport): manifest
re-verification, seat pinning, concurrent judgements without cross-talk, same-provider seats.

Not proven:

- **R3.** Opened only once ever, under induced disagreement on Orca. Never on a real question.
- **Image judgement.** The actual reason this exists (LoRA checkpoint comparison) got as far as a
  verified D1 with 317 manifest entries and a clean R1 — then died to an Orca defect. Never retried
  on Paseo.
- **Antigravity as a seat.** `agy` has no ACP or Paseo provider entry, so it is not a seat today.

## Cost

Thirty-four commits on Orca in two days, roughly thirty percent of which was forward progress on
committee and the rest was Orca's worker-launch path. Four premises turned out false after hours
each (model "cannot launch", GUI offered a bad effort, fifteen leaked processes, "the delivery
race"). Every real defect was found by running it, none by reading tests.

The lesson that transfers: **do not build the judgement layer on a transport that needs a week of
forensics to deliver a prompt.** stdin and JSON.
