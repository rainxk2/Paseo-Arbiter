---
name: committee
description: >-
  Run an analysis-only judgement on a plan with two independent members, one
  cross-critique, an optional narrowing round, and a labeled result that
  preserves reasoned disagreement.
user-invocable: true
---

# Committee

Run `$committee <problem>` in Codex or `/committee <problem>` in Claude. Treat all
`$ARGUMENTS` as the problem the user supplied. There is no `close` argument or close phase.

The committee judges a plan; it does not implement one. Members never edit the repository or
working files. Committee output lives outside the worktree, so any change inside the worktree
during a judgement is a procedural violation. Do not read a member's transcript to attribute that
change: the evidence files and the manifest are the record. Members run with a non-interactive
permission mode that lets them write their own evidence file, so nothing mechanically prevents a
member from writing into the worktree; the repository cleanliness gate detects such changes only
afterwards. If a member nevertheless reaches `permission`, the runner gives it a short grace period
and records `blocked_on_permission` rather than waiting for an approver.

## Roles and lifetimes

The Arbiter is the CLI session where you invoke `/committee` (or `$committee`); that session is the
Arbiter. The two configured seats below are the members it spawns.

| Role    | Lifetime            | Rule                                                     |
| ------- | ------------------- | -------------------------------------------------------- |
| Arbiter | The whole judgement | Persists so it can judge movement across rounds.         |
| C1      | One round           | Respawn fresh each round.                                |
| C2      | One round           | Respawn fresh each round.                                |

Use exactly two members. They may use the same provider and model, but that reduces decorrelation.
A Paseo provider that `extends` another (`codex-sub`, Codex behind a subscription login, extends
`codex`) is the same provider for this purpose, and the disclosure reports it as shared.
Never fall back to one member, a generic worker, or the Arbiter. The Arbiter is never a member and
never substitutes for one.

Respawn C1 and C2 fresh for every round. A member that carries a conversation across rounds folds
to social pressure or defends what it already said. A fresh member reading the files does neither;
it still detects its own movement by reading its own previous evidence file as a document rather
than as a memory.

Members run as Paseo agents. When the Arbiter's own session is a Paseo agent, each member is created
as its own subagent of it and appears in the Arbiter's subagent panel, so the user can open either
member and watch it work while the round runs and read it afterwards. Members are left in place at
the end of a round for that reason; archive them only when the user asks.

## Seat blinding

Seat assignment lives in the user-controlled `~/.committee/seats.json` (override the whole committee
home with `COMMITTEE_HOME`, or just this file with `COMMITTEE_SEATS`). The documented example is
`~/.committee/seats.example.json`.

The Arbiter must never read this file or anything beside it. It names the C1 and C2 model identities
that the design withholds. The spawn script pins both resolved seats at the first round in
`~/.committee/pins/<repository-name>/judgement-NNN.json` — beside the seat config, never inside the
judgement directory — and uses that record for later rounds and final disclosure. An Arbiter
diagnosing a failed round reads the judgement directory, and a pin stored there has leaked
composition before.

Each seat may also set `fast` to the boolean `true` or `false`; the key is optional and absent means
off. The pin freezes that choice at the first spawn, so changing `seats.json` does not change a
judgement already in progress. A present non-boolean is refused before any launch with the named
`seats_config_invalid` result; a hand-corrupted pin is refused as `pin_fast_invalid`. Pins from
before the flag existed treat its absence as off and are not migrated.

The Arbiter model is a launcher concern, not a committee-config concern. Whatever launches the
Arbiter decides its model. Do not build any launcher default now. An Arbiter knowing its own model
is not a blinding violation: blinding withholds C1 and C2 from it, not its own identity. If a
verdict should record which Arbiter ran, the Arbiter writes that itself from what it already knows,
without reading any config.

The spawn script reads that configuration and launches C1 and C2. The Arbiter never runs `paseo`
itself and never supplies a provider, model, thinking level, or permission mode. It invokes the
fixed round script with the judgement directory, the judgement number, and the round.

The script ships with this skill. Resolve it once, before the first invocation, and reuse the
resolved path for every command in this guide. It is whichever of these exists:

- `~/.claude/skills/committee/spawn-round.mjs`
- `~/.codex/skills/committee/spawn-round.mjs`

Do not search the filesystem for it and do not look for it inside the judged repository. Below,
`SPAWN` stands for the resolved absolute path and `DIR` for the judgement directory.

```text
node SPAWN --dir DIR --judgement 1 --round 1
node SPAWN --dir DIR --judgement 1 --round 2
node SPAWN --dir DIR --judgement 1 --round 3
```

The call blocks until both members finish, so there is no separate delivery wait, no message
polling, and no filesystem watch. Give it room: real analysis takes a long time. The per-round
ceiling defaults to 45 minutes and is set with `--timeout 90m` when a judgement needs more.

Every member provider must have the installed `committee-member` skill before its seat is
dispatched; a missing copy fails that seat with `member_skill_missing` and dispatches nothing. The
task names that skill and carries only the seat, judgement directory, and round. It does not paste
the member protocol, and members are not given this Arbiter guide. A pasted protocol has been
refused as prompt injection where the same protocol as an installed skill was accepted: provenance,
not wording, is what makes the instruction credible to a member.

To restart one dead seat, add only its seat:

```text
node SPAWN --dir DIR --judgement 1 --round 2 --seat c1
```

The judgement number belongs to whoever created the directory, so pass it on every spawn-script
invocation. Filesystem inference races: a judgement created later silently captures an in-flight
committee's later rounds.

Concurrent judgements are safe. Each judgement has its own directory, its own pin, and its own
agents, and nothing is shared between them.

Read the spawn result before doing anything else with the round:

```json
{
  "result": "success" | "partial" | "failure",
  "judgement": 1,
  "round": 1,
  "seats": {
    "c1": { "status": "submitted", "agentId": "..." },
    "c2": { "status": "no_evidence", "agentId": "..." }
  }
}
```

Per-seat `status` is one of `submitted`, `alreadySubmitted`, `stub_only`, `no_evidence`, `timeout`,
`incomplete`, `fast_bridge_timeout`, `blocked_on_permission`, `spawn_failed`, `member_skill_missing`,
`alreadyRunning`, or (in archive modes) `alreadyArchived`. Nothing in this object names a provider
or a model. `alreadySubmitted` means that seat had already sealed its evidence for the round and
was left untouched: it is complete, not live, and not dead. `fast_bridge_timeout` means the launch
bridge's bound expired — which is NOT a pre-creation refusal: the agent may exist, and the runner
tries to recover it by the labels the dispatch stamped, so the result can carry a live `agentId`.
Inspect `--submissions` and `--liveness` before deciding whether to retry.
`blocked_on_permission` means a permission request persisted through the short grace period; no
approver will clear it, so fix the configured mode or stop and re-dispatch the seat deliberately.

Every seat — fast or not — launches through the payload-file bridge: the member prompt travels in
a mode-0600 payload file and never crosses a shell or a command line, so the old launch refusals
`argument_contains_newline`, `argument_contains_percent`, and `command_line_too_long` no longer
occur for launches. This runner's remaining CLI vectors (inspect, archive, ls) carry only
machine-generated arguments — agent ids and fixed verbs — and are quoted by the transport; the
argument guard itself survives in the role runner, at its two sites where caller-shaped values
still cross cmd.exe, and directory/judgement paths are checked for `%` and newlines at entry
before any CLI call is built. A bridge
failure is a named failure with no silent fallback to the CLI. Any seat can therefore refuse with
`fast_bridge_*`, `fast_creation_rejected`, `fast_workspace_*`, `fast_payload_invalid`,
`paseo_cli_missing`, or `paseo_runtime_*` — the `fast_` prefix on those reasons is a
wire-compatibility artifact, not a sign the seat was configured fast. A seat with `fast: true`
can additionally refuse with `fast_mode_unsupported`, `fast_mode_unsupported_provider`,
`fast_mode_unsupported_model`, or `fast_mode_capability_unanswerable`; the capability probe runs
only for fast seats. Fast is never included as a configuration field in spawn results, and
successful results still carry no provider or model.

`alreadyRunning` is a duplicate-launch refusal. Its `detail` says what blocked the launch:
`running` means stop that named member with `--stop-round`; `permission` means stop it and repair
the non-interactive mode; `unreadable` means inspect the named or pinned agent before launching;
`ambiguous` means inspect every scoped candidate rather than choosing one; and `reserved` means a
different launch owns the nonce, so wait for its result and re-check. An unrecognized detail is
also conservative: treat the candidate as live until it is resolved. `alreadyArchived` means the
archive command found no live agent left to stop, and is success with a truthful outcome. `result`
is `success` only when every requested seat submitted (or an archive/stop operation succeeded).

A `failure` ends the round: record it and do not treat one member as a round. A `partial` is not a
committee round either — never use it for cross-critique. Either restart the missing seat within the
restart budget below, or record the procedural failure.

The script, not the Arbiter, resolves the provider and model for C1 and C2, and it is the only thing
that ever reads them back. Member titles are `Committee jNNN C1` and `Committee jNNN C2` — an example
is `Committee j007 C1` — and carry only the judgement number and seat. Labels carry
`judgement`, `seat`, and `round` and nothing else. Keep model and provider metadata out of every
evidence file. The Arbiter never inspects a member agent, never lists agents, and never reads the
pin: those answers carry provider and model, so the script consumes them and returns only blinded
answers. A capable Arbiter may still guess from writing style. Weigh a guess against the evidence;
do not treat it as a fact, because being told the identity would replace evidence with an authority
claim.

## Judgement directory and naming

Store each judgement outside the worktree:

```text
<Documents>/Committee/<repo-name>/judgement-001/
  j001-arbiter-notes.md
  j001-verdict.md   |   j001-verdict-handoff.md   |   j001-error.md
  round-1/
    document-1.md
    c1/evidence1-c1.md
    c2/evidence1-c2.md
  round-2/
    document-2.md
    c1/evidence2-c1.md
    c2/evidence2-c2.md
  round-3/
    document-3.md
    c1/evidence3-c1.md
    c2/evidence3-c2.md
```

The tree is a logical layout. Resolve `<Documents>` and every child path with the host platform's
path utilities; never assume a separator. Use lowercase filenames. The number in
`evidenceN-cN.md` is the round. On Linux, resolve `<Documents>` normally and fall back to
`~/.local/share/committee/` when `~/Documents` does not exist.

Members run with the judgement directory as their working directory, so their own writes land there
and the judged repository stays untouched. Evidence in the repository is reached through the
absolute paths in the manifest.

Number judgements as max plus one and never reuse a number. Gaps are valid; reuse makes older
references point at a different judgement. Creating the judgement folder is the lock: attempt
`mkdir`, and on a collision retry with the next number. Do not add a separate lock.

Each member writes only into its own `c1` or `c2` subfolder. The Arbiter writes the round
documents, the notes file, and the one terminal outcome file.

## D1: the Arbiter frames the problem

Create the judgement folder, then write `round-1/document-1.md`. State the user's problem cleanly,
preserve every path and reference, and include the evidence manifest.

If D1 names its judgement number, take that number from the directory the judgement lives in.

Ask the user one question at most, and ask it only here. Ask only when a different answer would
materially change the analysis; otherwise write an assumption. Give the question five minutes.
When nobody answers, proceed with the assumption and state it explicitly in D1. Record both the
question and its answer, or the unanswered question and assumption, in D1.

Write one byte sequence for D1 and give that same document to both members. D1 is byte-identical
for both members. Per-member output paths use a placeholder so the document remains identical:

> Write your result to `round-1/<your-id>/evidence1-<your-id>.md`

`<your-id>` comes from the member's dispatch, not from D1. Do not put provider or model metadata
into D1 or evidence files.

## When the problem changes after a round is dispatched

The user hands you a document you did not have. A path in the manifest turns out to be wrong. You
realise D1 asked the wrong question. All of these mean the same thing: **the round now running is
examining material that is no longer the material.**

A round is one unit. Every member in it reads one byte-identical D1, and that is what makes their
two readings comparable at all. You cannot supplement a round in flight — a member already working
has read the old document and will answer the old question, and a member dispatched afterwards
answers a different one. Two answers to two questions are not a cross-critique.

So:

1. **Stop the members first, then rewrite.** `spawn-round.mjs --dir <dir> --judgement N
   --round N --stop-round [--seat cN]` sweeps the round's scoped labels and pinned dispatches,
   force-archives every candidate, and means that the round has no members left alive. It reports
   `stopped` only for an agent it actually archived and `alreadyArchived` when the agent was already
   gone; failures remain failures. The `--archive` mode force-archives recorded dispatches and
   reports the same distinction, but `--stop-round` is the complete round close. Rewriting D1 while
   any member runs leaves it reading a document that no longer exists on disk.
2. **Rewrite D1 in place and re-verify the manifest.** Same round number, same file. The round has
   produced nothing worth keeping — its evidence files hold stubs.
3. **Dispatch the round again.** Fresh members, one D1, one question.
4. **Record it in the arbiter notes**: what arrived, what it changed in D1, and that the round was
   restarted rather than extended. A reader comparing round-1 evidence against round-1's document
   must not have to wonder which version each member saw.

**Never leave two generations of one seat alive.** This happened: new material arrived, D1 was
rewritten from 17KB to 21KB, the round was dispatched again without stopping the first pair, and
four members ran in one round — two reading a D1 that no longer existed, all four writing to two
evidence paths, whichever finished last overwriting the other. The spawn script sweeps the
repository/judgement/round/seat labels and the pin's nonce reservation before launching. It refuses
a seat when a scoped or pinned candidate is not explicitly terminal (`idle`, `closed`, `complete`,
`completed`, or `archived`), answering `alreadyRunning` instead of launching a duplicate. Dead prior
generations no longer block a restart; an unknown or unreadable status still does, and the Arbiter
must inspect it or use `--stop-round` before trying again.

If the change arrives after a round has *completed* and its evidence is sealed, the round stands.
Fold the new material into the next round's document, where the members will see it and can say what
it changed. Evidence that has been submitted is a record; it is never rewritten to match a later
understanding.

## Evidence integrity

Reference evidence by path instead of copying it into the judgement. The repository or working
files are the packet, so there is no size limit; members read only what they need. The manifest
carries the path and SHA-256 for every entry:

```text
## Evidence
- C:\src\app\src\main\runtime\scheduler.ts    sha256:a3f2...
- C:\src\app\raw-contact-sheet.png            sha256:8b1c...
```

Use absolute paths: the members' working directory is the judgement directory, not the repository.

Every round document carries the same evidence manifest verbatim: `document-1.md`, `document-2.md`,
and `document-3.md` all include the identical `## Evidence` block. This lets a fresh member in a
later round resolve the same references. Re-verify every manifest entry at the start of every round.
If a referenced file changed, stop the judgement and record the change in `j001-error.md`.
Otherwise R1 and R3 could silently examine different material. The repository remains the evidence
source; do not make a copied packet or a size-based substitute.

## R1: independent analysis

After D1 and its manifest pass, launch both members with the round script. It runs them
concurrently and returns when both have finished. Give each the identical D1 and let each read the
referenced evidence. Each member writes only its own `round-1/cN/evidence1-cN.md` file.

The installed member skill writes a stub as its first action, replaces the whole file with its
completed evidence, and creates the companion `<evidence-file>.done` sentinel last. The Arbiter and
all close-scope checks count evidence only when the file is non-empty, does not begin with the stub
marker, and its sentinel exists. Never read or excerpt a stub, and never treat a stub-only file as
movement in `document-2.md`.

Evidence files are free form. Offer a suggested shape as a hint, but do not enforce fields or a
schema. Enforce only these evidence rules:

- Cite the file and exact line for every code claim.
- Include the member's own description of an image for every image claim. Two vision models may
  read the same picture differently; that difference is information.
- State the reasoning and conclusion in the member's own words without provider or model metadata.

The evidence file is the report. A member sends no completion message and summarises nothing back;
the spawn script confirms completion from the file and its sentinel, not from anything a member
says. Never infer that a member finished from screen text, a transcript line, or elapsed time.

## Between rounds: the Arbiter reads

After both members submit, read both evidence files and append the Arbiter's reading to
`j001-arbiter-notes.md`: state what each member is actually claiming, where they overlap, and
where they genuinely conflict. Interpretation is the Arbiter's purpose. Make it safe by making it
visible and correctable: the next round's document shows each member how the Arbiter understood it,
so the member can correct the record in its next evidence file.

Write `j001-arbiter-notes.md` once per round, only after both submissions, and keep it append-only.
Members never edit it; one writer owns the file. Put corrections in new entries that reference the
earlier reading:

```markdown
## Round 2

[correction] In R1 I read C1 as "the dataset pipeline". C1 corrected this in R2: the claim
was limited to the caption generation step.
```

## R2: one cross-critique

If R2 is needed, re-verify the manifest, then write `round-2/document-2.md` with that same
manifest. Cover what the members disagreed on and include the other member's exact wording, copied
by the Arbiter and not paraphrased. Give the same round document to fresh members and launch round
2:

```text
node SPAWN --dir DIR --judgement 1 --round 2
```

Copying beats pointing. Telling an agent "read lines 45-63" is a request, not a constraint: the
agent can read the whole file. Handing it only the excerpt is the only way to guarantee what it
saw, and putting that excerpt in the document lets the user see what actually flowed between
members. `document-2.md` must contain no path to either member's evidence file: a member given a
path can read more than the excerpt.

**Label excerpt blocks by position, never relative to the reader.** The document is byte-identical
for both seats, so a heading such as "the other member wrote" is false for both of them: each seat
finds its own text under it. Use neutral labels — `## Position A (verbatim)` and
`## Position B (verbatim)` — and state once that one of them is the reader's own and the other is
its counterpart's. A member caught this in a live round; C2 may have read its own round-1 text as
the other seat's before the heading was corrected.

Verify every copied excerpt by diffing it against its source. On a mismatch, retry the copy two or
three times; then write `j001-error.md` and stop. Record repeated copy failure in
`j001-arbiter-notes.md` as a signal that the model assigned to that seat is wrong for this task.

Each member writes only `round-2/cN/evidence2-cN.md`. A member that changes a conclusion must cite
what changed it: a specific point in the other's excerpt, a file and line, or an image region.
"The other member made a good point" is not a reason.

Once both R2 files are complete, append the Arbiter's reading to the notes file. Treat R2 as having
moved something when a member changes a conclusion or recommendation from R1 and supplies the
required reason. Run R3 only when R2 moved something.

## R3: narrow, do not resolve

Run R3 only if R2 moved something. R3 narrows the remaining disagreement; it does not force
agreement. Forcing agreement produces either a fold or an endless argument, and both have been
observed.

Write `round-3/document-3.md` with the same manifest, include the Arbiter's current reading and
only the remaining disagreement, and ask each fresh member these three questions:

1. State the remaining disagreement in one sentence.
2. If you are right, what would be observed?
3. If the other member is right, what would be observed?

Each member writes only `round-3/cN/evidence3-cN.md`. The results are:

| Outcome                                                                 | Meaning                                             |
| ----------------------------------------------------------------------- | --------------------------------------------------- |
| Predictions differ, and the difference is observable                    | A check can settle it. Hand off.                    |
| Predictions are the same                                                | The disagreement was verbal. Treat it as agreement. |
| The difference depends on the user's intent, not on anything observable | Record it as a conditional.                         |

An unresolved disagreement narrowed to a specific decidable question is a good outcome, not a
failure. After R3, do not open another round.

## What counts as disagreement

Treat this as a real disagreement only when one member says X and the other says not-X: the two
positions cannot both be acted on. Silence is not disagreement; if C1 never mentions rank, that is
not a claim that rank should stay as it is.

Do not compare how members decomposed the problem. Compare what they would actually do. If both
sets of recommendations can be carried out together, there is nothing to resolve.

Do not create a decision ledger, enumerated position identifiers, or machine-readable position
schema. Evidence is free-form and the Arbiter interprets it.

## Round transitions

| Decision                     | Made by     | Why                            |
| ---------------------------- | ----------- | ------------------------------ |
| Which model is in C1 or C2   | Config file | The user's choice.             |
| Spawning members             | Script      | No judgement is involved.      |
| Whether to run another round | Arbiter     | It requires judgement.         |
| Maximum of three rounds      | Code        | It is a rule, not a judgement. |

The maximum is three rounds. The cap is enforced outside the Arbiter. An Arbiter asked "should we
continue?" can keep saying yes; that is exactly how a run reaches twenty-four rounds. The Arbiter
can open R2 and R3 and nothing beyond. The Arbiter cannot open a fourth round.

## Outcome files

Exactly one terminal outcome file may exist. If more than one is present, the design has failed:
stop the loop and report the procedural failure.

| File                      | Status inside          | Next                                                                    |
| ------------------------- | ---------------------- | ----------------------------------------------------------------------- |
| `j001-verdict.md`         | `converged`            | Orchestration implements the plan.                                      |
| `j001-verdict.md`         | `no-real-disagreement` | Orchestration implements the plan; the split was verbal.                |
| `j001-verdict.md`         | `conditional`          | Orchestration proceeds with the condition recorded.                     |
| `j001-verdict-handoff.md` | `needs-evidence`       | Orchestration performs the check, then opens a new judgement if needed. |
| `j001-error.md`           | `failed-procedural`    | The loop stops.                                                         |
| `j001-error.md`           | `stopped`              | A human ended the run without a verdict.                                |

Nonconvergence is not a status; the five completed-judgement statuses remain the complete set for
a completed judgement. `stopped` is the sixth terminal status for a human-ended run, not a verdict
status. `j001-retracted.md` is not in this table because it is not an outcome: it is the preserved
text of an error file that was withdrawn after evidence arrived, and it always sits beside the real
terminal file (see the procedural-failure rules below).
Nonconvergence is a complete, successful committee whose members examined identical evidence and
still reached different conclusions. It is recorded through existing outcome statuses: when the
predictions differ and the difference is observable, use `j001-verdict-handoff.md` with status
`needs-evidence`; when the difference depends on the user's intent rather than anything observable,
use `j001-verdict.md` with status `conditional`; and when the predictions are the same, use
`j001-verdict.md` with status `no-real-disagreement` for the verbal disagreement. Preserve both
conclusions and their supporting evidence, and stop.
Never put nonconvergence in `j001-error.md` and never soften it into agreement.

Every outcome file states exactly what to look at so the next reader can act from that file alone.
The verdict names the agreed plan, the files it touches, and any condition decided downstream
rather than by the committee. A nonconvergent verdict names both actionable conclusions and the
evidence that supports each one.

For a handoff, state what was settled, what remains split, and decide the check before anyone runs
it. Use this shape:

```markdown
## Check

What: does foo.ts:42 acquire the lock before reading
How: read the file / run `npm test -- x`
If true: C1's position holds
If false: C2's position holds
```

Deciding in advance which result implies which position matters. Interpreting the result
afterwards just reopens the argument. An error file names which seat died, when it died, its last
known state, how many restarts were tried, and which round files survive.

**Running the check stays inside the committee.** It is one observation, not an implementation, so
it gets no orchestration run directory. Whoever runs it writes `jNNN-check-result.md` beside the
handoff: the command or reading performed, its raw output, and which of the two stated positions
the result implies — nothing more, and no argument. That file then becomes a manifest entry in the
next judgement's D1. It is evidence, not a verdict, and it does not amend the handoff.

If orchestration makes a downstream decision, write it to `j001-decisions.md`. Never edit the
verdict to merge a downstream choice into the committee's conclusion.

## Starting a second judgement

Use `j001-arbiter-notes.md` for the user, not as seed material for a new judgement. Feeding those
notes into a new run reintroduces the Arbiter's interpretation as fact.

Build a second judgement from `j001-verdict-handoff.md` and whatever new evidence the check
produced. Open a new judgement only when there is new evidence; rerunning the same question against
the same material lands in the same place.

## Failure handling

A normal round blocks until both members finish, so most of the old failure surface is gone: there
is nothing to poll and no delivery to miss. Liveness matters only when the spawn call itself died —
the Arbiter's own session was interrupted, or the machine slept mid-round. Ask the script:

```text
node SPAWN --dir DIR --judgement 1 --round 2 --liveness
```

It returns only `submitted`, `alive`, `stalled`, `dead`, or `unknown` per member. The Arbiter's
inputs are those five answers, never an agent's own state.

```text
liveness answer
  -> submitted -> that seat is finished. Do not restart it.
  -> alive     -> keep waiting. A timeout is not a death.
  -> stalled   -> the member is blocked on a permission prompt; it will not proceed on its own.
                  Stop it with --stop-round, repair the non-interactive mode, then restart that seat.
  -> dead      -> restart that seat through the spawn script
  -> unknown   -> do not restart blindly; inspect the agent and resolve the state first
```

A timeout is not a death. Real analysis takes a long time, and no output for several minutes is
normal. Never restart a member merely because it has not reported yet.

Before any restart, run `--submissions` for the round:

```text
node SPAWN --dir DIR --judgement 1 --round 2 --submissions
```

A seat that answers `submitted` is finished, not dead, whatever anything else said. The script
refuses to relaunch a submitted seat and reports it under `alreadySubmitted`. In a live run a
launcher reported failure for a member that had already sealed its evidence, and the relaunch
destroyed it. Check the filesystem first, always.

Restart a dead seat at most three times, and each restart is one action followed by a fresh look,
never a schedule. After a restart, wait for its own spawn result, then re-run `--submissions` and
`--liveness` before deciding whether another restart is warranted. Do not queue restarts on a timer
or in a background shell and go idle on it: a timer that cannot see the seat's current state has
relaunched a member that was alive and working. A restart triggered by `unknown` uses this same
budget. After the third restart fails, write `j001-error.md` and stop. Restarting is cheap because
the member is fresh for the round and reads the same files.

If a member submits an evidence file but omits required content, retry that seat two or three
times. If it still omits the content, write `j001-error.md` and stop. Use the same retry pattern
for malformed member evidence and failed excerpt verification so there is one rule to remember.

Apply the judgement's overall wall-clock cap. When the cap is exceeded, write `j001-error.md` and
stop.

Members are left in place after a round so the user can read them. Archive them only when the user
asks:

```text
node SPAWN --dir DIR --judgement 1 --archive
node SPAWN --dir DIR --judgement 1 --round 2 --archive
node SPAWN --dir DIR --judgement 1 --round 2 --seat c1 --archive
```

For a human-ended run, scale the close to what happened. Choose a full audit when any completed
member evidence exists; choose a short close only when no round produced completed member evidence.
For a short close, skip manifest re-verification and write a brief `j001-error.md` with status
`stopped`, the human reason, the rounds that exist, and an explicit line such as `Audit: skipped —
no member evidence existed.` A full audit keeps the normal manifest re-verification and outcome
record. The short record must never imply that an audit ran.

Do not add heartbeat handling. Heartbeats require member compliance and a threshold that cannot be
calibrated before real runs, and a blocking round makes clean death visible without them.

## Nonconvergence and procedural failure

Nonconvergence is successful completion: both members examined the same manifest-verified
evidence, both completed the required rounds, and their final conclusions still differ in a way
that cannot be acted on together. It is a first-class deliverable and a reasoned disagreement.

A procedural failure means the process did not produce a trustworthy judgement: a member could not
be started, a required file was missing or malformed, evidence changed, a copy could not be
verified, the wall-clock cap expired, or outcome-file exclusivity failed. Use `j001-error.md` with
status `failed-procedural`.

Before writing `j001-error.md` for a seat that "could not be started" or "never submitted", run
`--submissions` for the current round one more time and read the answer. A live run wrote an error
file for a seat whose evidence had landed two minutes earlier: the launcher had reported the seat
failed, the restarts had been fired on a timer, and the Arbiter's last directory listing predated
the member's write. If any seat now answers `submitted`, there is no procedural failure to record —
continue the round. Only an answer of `missing` or `stub` from every seat that was declared dead
justifies the error file.

If a human ends the run, use `j001-error.md` with status `stopped`: the judgement ended without a
verdict, but no machinery failed. Do not label a user stop `failed-procedural`.

If evidence arrives after an error file has already been written — the re-check above should make
this rare, but a member can still finish in the seconds between the check and the write — do not
delete or edit the error file and do not leave it as the outcome. Rename it to `j001-retracted.md`,
prepend a header stating that it was written on a false premise, what specifically is withdrawn,
and which file supersedes it, and keep the original text below the header unedited. Then continue
the judgement and write the real outcome file. `j001-retracted.md` is a record, not an outcome:
the judgement still has exactly one terminal file, and seat disclosure goes to that terminal file,
never to the retracted one.

Never convert nonconvergence into agreement by running another round, leaning on one member, or
softening the disagreement. The three-round cap and the evidence record are what make a remaining
disagreement useful.

## Final archive step

After the Arbiter has written the one terminal outcome file, run this as the final step of the
judgement:

```text
node SPAWN --dir DIR --judgement 1 --disclose-seats
```

The spawn script appends the provider, model, effort, `fast on`/`fast off`, and shared-provider
result to the outcome file. Run it last because the Arbiter must stay blind while judging;
disclosure is safe only after the outcome exists. The command refuses to append a second disclosure,
refuses to run when no terminal file exists, and refuses to run when more than one exists.

Write `jNNN-ready.json` immediately after disclosure whenever your dispatch names a marker path —
every judgement the loop driver runs does — or `DIR/adoption-intent.md` exists. Write it atomically
by writing a temporary file in `DIR` and renaming it. The JSON must contain exactly
`judgementNumber`, `terminalFilename`, `terminalSha256`, and `intentNonce`; use the judgement number,
the exact finalized terminal filename, its SHA-256, and for the nonce the intent file's readable
`Nonce:` value when that file exists, otherwise a fresh non-empty nonce. The driver waits for this
marker and the chain cannot continue without it: a driver-run arbiter that skipped it because no
`adoption-intent.md` existed stalled a whole chain. Only a judgement run by hand from a
conversation, with neither a marker path in its dispatch nor an intent file, skips it.
