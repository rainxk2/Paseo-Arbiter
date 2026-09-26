# The loop — committee, orchestration, and what joins them

[한국어판](loop-architecture.ko.md)

How a problem becomes a decision, a decision becomes code, and code that cannot be written becomes
a new decision. Written 2026-08-22, after committee was ported to Paseo and proven through a real
two-round judgement.

## The shape

```
                              problem
                                 │
              ┌──────────────────▼──────────────────┐
              │            COMMITTEE                │
              │  D1 → R1 (blind) → R2 → R3 … Rcap   │
              │  two members, one arbiter           │
              └──────────────────┬──────────────────┘
                                 │ one terminal file
         ┌───────────────────────┼───────────────────────┐
         │                       │                       │
   verdict.md              verdict-handoff.md        error.md
   converged               needs-evidence            stop
   no-real-disagreement          │                       │
   conditional                   │                       ▼
         │                       │                    human
         │                       │
         │              ┌────────▼────────┐
         │              │  run the check  │  ← stays inside the committee
         │              └────────┬────────┘
         │                       │ jNNN-check-result.md = new evidence
         │                       └──────────► new judgement
         ▼
┌────────────────────────────────────────────┐
│           ORCHESTRATION                    │
│  orchestrator   — never edits a file       │
│    ├─ finder ──────────┐                   │
│    │      ▲            ▼                   │
│    │      └──── implementer                │
│    │                   │                   │
│    │              reviewer                 │
│    │                   │                   │
│    ├── cross-verify ◄──┘                   │
│    └── merge (orchestrator)                │
└────────────────────┬───────────────────────┘
                     │ one terminal file
     ┌───────────────┼───────────────┬───────────────┐
     │               │               │               │
 shipped        escalated     failed-procedural   stopped
 (merged)            │               │               │
     │               │               ▼               ▼
     ▼               │             human           human
   done              │
                     │  first time for this question ──► new judgement
                     └─ already asked once ──► orchestrator decides, run continues
```

No arrow in this diagram waits for a human. `failed-procedural` and `stopped` reach one because the
machinery broke or a person chose to step in — not because the loop paused for approval.

## What each layer owns

| | Committee | Orchestration |
|---|---|---|
| Question it answers | *What is right?* | *Is it built and does it hold?* |
| Writes code | never | the implementer only, in a worktree |
| Decorrelation | **the point** — blind members, seat blinding | not needed; identity is useful here |
| Rounds | 3 by default, configurable from 3 to 10, enforced outside the arbiter | tasks, not rounds |
| Terminal files | verdict / verdict-handoff / error | outcome.md |
| Escalates to | nothing — it is the top | committee |

The division is not "planning vs doing". It is **decisions vs facts**. A committee round is
expensive because it buys an independent, evidenced decision. An orchestration task is cheap
because it acts on a decision already made. The moment orchestration finds itself *deciding*, it
has drifted, and the escalation edge exists to catch that.

## The three handoffs

Every handoff is a **file**, never a message. This is not stylistic: on the old transport, every
message-passing mechanism eventually delivered a message twice, dropped one, or delivered a
truncated one, and the file on disk was the only thing that never lied.

### 1. Committee → orchestration (implement)

`jNNN-verdict.md` with status `converged`, `no-real-disagreement`, or `conditional`.

Orchestration copies it to `source-verdict.md` at the top of its run directory and never edits it.
A `conditional` verdict carries a condition decided downstream: the orchestrator records its choice
in `decisions.md` and never folds the choice back into the verdict.

### 2. Committee → orchestration (check)

`jNNN-verdict-handoff.md` with status `needs-evidence` carries a `## Check` block that names, in
advance, what to observe and which result implies which position:

```markdown
## Check
What: does foo.ts:42 acquire the lock before reading
How: read the file / run `npm test -- x`
If true: C1's position holds
If false: C2's position holds
```

**Decided: this stays inside the committee.** A check is not an orchestration run and gets no run
directory. The loop begins at the committee and a `needs-evidence` handoff is the committee asking
for one observation, so the committee's own machinery carries it: the check is run, its result is
written beside the handoff as `jNNN-check-result.md`, and that file becomes a manifest entry in the
next judgement's D1.

Building a full run directory for what is usually one command would put orchestration ceremony in
front of a committee question. Deciding the implication in advance — which the `## Check` block
already does — is what stops the result from reopening the argument.

### 3. Orchestration → committee (escalate)

`escalation-NNN.md` names: what was being implemented, what stopped it, what the orchestrator
already checked and ruled out, and **the single question the committee must answer**.

That file is the *seed* for the next judgement's D1 — it is not a D1. The new arbiter writes D1
itself, because a document written by the layer that got stuck carries that layer's framing, and
framing is exactly what a fresh judgement must be free of. This mirrors the rule that a judgement's
arbiter notes are for the user, never seed material for the next judgement.

## Cross-verification, and why it is the load-bearing part

The reviewer is not the last word. The flow is:

```
implementer ──diff──► reviewer ──review-1.md──► orchestrator
                                                    │
                                    ┌───────────────┴───────────────┐
                                    ▼                               ▼
                          mechanical re-check              second reviewer
                       (run the test, read the diff)      (fresh session, blind
                        — the orchestrator does this       to review-1, same diff)
                        itself, and records that it did)          │
                                    └───────────────┬───────────────┘
                                                    ▼
                                          agree ──► act
                                       disagree ──► escalate
```

A single reviewer shares the brief, the framing, and often the model family with the implementer it
is checking. Accepting its verdict unchecked is the same autocorrelation the committee exists to
break, just moved downstream one layer. So:

- **Mechanical first.** Any review claim that a command can settle is settled by running it. The
  orchestrator runs it and records the command and its output. A claim nothing can check is not yet
  a finding.
- **Independent second.** For judgement claims — wrong abstraction, will not scale — a fresh
  reviewer session gets the same diff and brief. The reviewer protocol forbids reading the first
  review; this is an instruction, not filesystem isolation. The same provider and model may be used,
  though a different provider can add diversity of judgement.
- **Disagreement is a committee question.** Two independent reviews that split on something that
  changes what to build is precisely the input committee is for. The orchestrator does not pick a
  side.

## Full automation, and where the safety actually is

**The goal is a loop that runs to completion without a human in the middle.** No approval gate on a
merge, on an escalation, or on a decision the verdict left open. A human reads the record
afterwards — `run.md`, `decisions.md`, `outcome.md` — not during.

That removes the obvious safety rail, so it is worth being explicit about what carries the weight
instead. Three things, and they are structural rather than procedural:

1. **Two separate reviews before any merge.** Each starts in a fresh reviewer session with its own
   output, and neither is instructed to read the other's review. Using the same model can produce
   correlated conclusions; nothing merges on one opinion.
2. **The orchestrator never edits a file.** It runs git operations and reads; it changes no content,
   ever. This is what makes it safe to let it merge — an orchestrator that could edit would become
   an unreviewed author, and its edits are the one class of change nothing here checks.
3. **Every decision is written down before it is acted on.** `decisions.md` is append-only. A choice
   nobody could later point at is a choice that was never really made.

## Worktrees and merging

**One worktree and one branch per task.** A worktree is a second working directory sharing one
`.git` with one branch checked out; parallel implementers need separate directories so their edits
cannot collide, so each gets a worktree and therefore a branch. Worktree granularity *is* branch
granularity — one decision, not two.

Dividing the work is the orchestrator's job and it is not mechanical: which tasks are independent,
which touch the same files and must be sequential. A bad division manufactures conflicts that
nothing else in the run would have produced.

**The orchestrator merges**, once the review and its cross-verification pass.

### A failed merge goes back to the implementer

```
merge fails
   │
   ▼
orchestrator aborts the merge      ← target branch untouched
   │
   ▼
orchestrator diagnoses it          ← reading only: which files, which hunks,
   │                                  what each side intends
   ▼
new implementer task               ← the diagnosis IS the brief
   │
   ▼
review + cross-verify + merge      ← a resolution is a code change like any other
```

The orchestrator diagnoses and the implementer resolves. That split is the whole point: conflict
resolution is editing, and the orchestrator does not edit.

## Loop termination

Loops die by never ending, and with no human gate the brakes have to be in the design.

| Scale | Brake |
|---|---|
| Round | `maxRounds` rounds maximum per judgement (3 to 10, default 3, set in the seat file), enforced by the seat runner, which refuses a round above it as `round_above_cap` |
| Round | every round after R2 opens only if the previous one moved something — the movement rule; a code-approach dispute is settled by rule (modularity, then simplicity) rather than by another round |
| Chain | **the same question never goes to the committee twice** |
| Chain | most forks are decided by the orchestrator and never escalate at all |

### The same question, once

This is the load-bearing brake. Before escalating, the orchestrator reads the chain's earlier
escalations; if this question or a materially identical one has already been sent, it is not sent
again. The orchestrator decides it, records the decision as a repeat in `decisions.md`, and
proceeds.

The reason is not politeness about cost. **A committee that has already answered a question will
answer it the same way.** Re-asking cannot change the outcome; it can only spend a judgement and
return to the same place, which is precisely the ping-pong that makes a loop infinite. It is the
round-count failure one scale up: an agent asked "should we go around again?" will keep saying yes.

### Most forks are not escalations

The far larger brake is that escalation is rare by construction. The orchestrator decides — without
asking anyone — technology and library choices the verdict left open, how to decompose a function,
where a file goes, naming, code style, error-handling shape, test structure, and anything else whose
answer does not change what the verdict asked for. Those go in `decisions.md` and the run continues.

Escalation is reserved for the three cases where the verdict itself is in question: a design choice
it never settled, two independent reviews splitting on what to build, or a premise the code
contradicts.

### A missing or wrong verdict does not stop the run

If the verdict did not converge, reads ambiguously, or turns out not to fit the code, the
orchestrator proceeds on its own judgement and records what it decided and why. Stopping is for a
machinery failure or a human who chooses to step in — not for an imperfect input.

## The chain, and how it is reconstructed

There is deliberately **no third directory tree**. A chain is reconstructed from the artifacts:

- an orchestration run's `source-verdict.md` names the judgement it came from
- a run that came from no judgement carries `source-plan.md` instead, naming the plan it started from
- a judgement's D1 names the escalation file it was seeded by
- all are append-only and none is edited after writing

Every `source-plan.md` in one chain holds the same bytes: the ones hashed when the chain started,
which are the ones its chain log and outcome record describe. The driver holds them rather than
re-reading the caller's file at each run, because the artifacts are the record — two files of the
same name holding different text, with the recorded hash matching only one of them, is not a chain
anyone can reconstruct. A caller who edits the file while the chain runs gets a warning in the
chain log at the point of detection, before the next stage launches; the chain finishes on what it
was started with, and the committee of such a chain is pointed at the frozen copy, never the live
file.

Two files in a run directory are the driver's verbatim copies of text it did not author —
`source-plan.md` and `asked-questions.md` — and they are inputs to a run, never its record of what
it implemented. Anything that reads a run to decide what it did must skip them: the adoption
already-used scan does, because a plan naming the verdict it came from is not a run that implemented
that verdict.

So `j001 → r001 → escalation-001 → j002 → r002` is walkable from either end, and the cap is a
count over that walk. A chain started from a plan walks `plan → r001 → escalation-001 → j001 → r002`:
the run numbering runs ahead of the judgement numbering, because the first run precedes the first
judgement. Nothing in the code cares — runs and judgements are numbered independently — but a reader
who assumes `jNNN` always precedes `rNNN` will read that tree backwards. A separate chain database
would be a fourth thing to keep consistent with the three that already exist.

## Directory layout

```text
<Documents>/Committee/<repo>/judgement-001/     ← decisions
  j001-arbiter-notes.md
  j001-verdict.md | j001-verdict-handoff.md | j001-error.md
  round-1/ round-2/ round-3/

<Documents>/Orchestration/<repo>/run-001/        ← facts and code
  run.md
  source-verdict.md            names judgement-001
  source-plan.md               a plan-started run: names no judgement, because there is none
  findings/f001-<slug>.md
  tasks/t001/{brief,result,blocker,review-1,review-2}.md
  decisions.md
  escalation-001.md            optional; seeds judgement-002
  outcome.md

~/.committee/                                    ← configuration, never read by an arbiter
  seats.json                   committee seat composition
  roles.json                   orchestration role composition
  pins/<repo>/judgement-NNN.json
```

Both trees sit outside the worktree, so history survives worktree deletion and the repository
cleanliness gate needs no exception.

## The chain's three entry routes

There are three ways into a chain, and iteration 1 has different ownership in each:

### Route A: an invoking conversation owns judgement 1

When a conversation invokes `/arbiter-loop`, that session is the Arbiter of the first judgement. It
allocates `<Documents>/Committee/<project>/judgement-NNN/` with the driver's max-plus-one rule:
choose the next number, attempt `mkdir`, and retry on a collision. Creating the directory is the
lock. Before round 1 it writes `adoption-intent.md`, one canonical field per line:

```text
Problem: <absolute problem file>
Repo: <absolute repository path>
Project: <project>
Judgement: <N>
Cap: <max-judgements>
Nonce: <fresh non-empty nonce>
```

`Nonce:` is mandatory. The adoption parser accepts plain, bolded, or bulleted `Key: value` lines in
any case, and `=` works. It does not parse `## Nonce: X` or `**Nonce (fixed):** X`; a malformed or
missing nonce fails closed. The same intent file records the literal continuation command:

```text
node loop-run.mjs --detach --from-judgement <absolute dir> --problem <problem file> --repo <repo path> --project <project>
```

The session then runs the normal committee protocol. After exactly one terminal file and seat
disclosure, it writes `jNNN-ready.json` atomically with exactly
`judgementNumber`, `terminalFilename`, `terminalSha256`, and `intentNonce`; the hash is over the
finalized terminal bytes and the nonce equals the intent file's nonce. Only then does it start the
continuation with `--detach`. The intent file leaves a dead conversation a self-explaining judgement
and a pastable command. Adoption uses that judgement as iteration 1, is idempotent, and refuses
`adopted_judgement_already_used` when a run already references it.

### Route B: the plugin Start tab

The plugin Start tab remains a non-agent driver launch. The driver creates and spawns the first
judgement. The rule is: *the driver arbitrates the first judgement unless someone hands it one.*

The driver has no resume operation. A completed session-owned judgement is continued only by the
explicit `--from-judgement <absolute-dir>` adoption path.

### Route C: a plan, and no first judgement

`--from-plan <absolute-file>` starts a chain whose iteration 1 is an orchestration run on the
caller's plan, with no committee before it. The committee is deferred, not skipped: the first
escalation opens the chain's first judgement, which judges the escalated question with the frozen
plan copy as standing context. The plan is validated once — absolute, existing, a readable
non-empty file — and read once; its bytes are carried, its SHA-256 recorded, and every run's
`source-plan.md` is written from that buffer before the stage launches. `--from-plan` conflicts by
name with `--problem` and with `--from-judgement`: all three name iteration 1's input. A plan start
spends iteration 1 of `--max-judgements`, exactly as an adopted judgement does.

Route C is **CLI/skill-invoked only**. The Start tab does not offer it: a plugin button passing a
flag that older deployed drivers lack would start nothing but a `bad_argument` refusal, and a test
pins the plugin start vector to carry no `--from-plan`.

## Adoption validation and driver safety

The driver validates adoption before detaching. The supplied path must be absolute, exist as a
directory named `judgement-NNN`, and be the highest-numbered judgement in its project. It must have
exactly one non-empty terminal whose number matches the directory. Its `jNNN-ready.json` must bind
the matching judgement number and terminal filename, contain a 64-hex `terminalSha256` that matches
the terminal bytes, and contain a non-empty `intentNonce`. `adoption-intent.md` must cross-check the
project and nonce. A run that already references the judgement is refused rather than continued a
second time. The adopted judgement counts against `--max-judgements` as iteration 1.

The committee-stage readiness gate requires the terminal and ready marker together. If a driver
stage fails after its terminal appears, the driver re-polls for the marker for a bounded 30-second
grace. If it still is not ready, the terminal is discarded and named in the chain log. The
judgement deadline covers driver-run committee stages; orchestrator stages have no default time
limit. A Route-A session judgement has a person, not a driver timer.

At the detached boundary, the driver removes `PASEO_AGENT_ID`, `PASEO_AGENT_CWD`, and
`PASEO_WORKSPACE_ID`, while keeping `PASEO_CLI`. Those caller-binding values would carry the
invoking conversation's parentage, cwd, or workspace into a driver that must outlive it. The driver
also refuses `--repo` when it resolves inside `~/.paseo/worktrees/`, with reason
`repo_inside_paseo_worktrees`. This guard exists because the `weak-bedbug` incident treated a
worktree as a chain repository and created `Committee/weak-bedbug/`, `Orchestration/weak-bedbug/`,
and `pins/weak-bedbug/` trees.

## Driver mechanics

`~/.claude/skills/arbiter-loop/loop-run.mjs`, invoked as `/arbiter-loop`. Not `/loop` — Claude
Code already owns that name for its recurring-interval skill.

```text
node loop-run.mjs --problem <file> --repo <path> [--project <name>]
                  [--max-judgements 3] [--judgement-timeout <duration>] [--run-timeout <duration>]
node loop-run.mjs --detach --from-judgement <absolute-dir> --problem <file> --repo <path> [--project <name>]
node loop-run.mjs --detach --from-plan <absolute-file> --repo <path> [--project <name>]
```

`--judgement-timeout` defaults to 55 minutes per round of the seat file's `maxRounds` — `165m`
at the default cap of 3 — and is a hard deadline; the arbiter-loop skill carries the worst-case
arithmetic and the operator's duty to raise it for a judgement expected to run its rounds long.
`--run-timeout` is optional; without it, the Orchestrator stage has no working-time deadline.

It spawns two kinds of agent and reads files between them: an **arbiter** following the committee
skill, and an **orchestrator** following the orchestration skill. It makes no judgements of its
own. Every decision belongs to one of those two; the driver decides only when to stop, and it
decides that from files on disk rather than from anything an agent reports about itself.

What it enforces directly:

- **A committee stage is finished only when two files pass.** The driver requires exactly one
  terminal file and the matching `jNNN-ready.json` marker; an orchestration stage requires its
  `outcome.md`.
- **The repeat-question brake.** Before each run it writes every question already escalated in this
  chain to `run-NNN/asked-questions.md` and names that path in the orchestrator's prompt. If the
  orchestrator escalates one of them anyway, the driver refuses to spend a judgement on it and
  stops. Matching is loose word overlap and deliberately errs toward "same": a false match costs one
  orchestrator decision, a false miss costs a whole judgement. The enforcing half is that refusal,
  which reads the escalation file rather than trusting the orchestrator; the prompt half is advice,
  and it is advice a path can carry and an argument vector cannot — a question is agent-authored
  prose, and `%` or `undefined` in it refused the whole stage launch while it was interpolated.
- **The iteration cap**, three by default. An adopted judgement and a plan start each spend an
  iteration without a driver-run committee; the finish message counts the judgements the driver
  actually ran.
- **Nobody is watching.** Both prompts say so explicitly. A guide that permits asking the user will
  otherwise stall a run that has no user.

## Transport, once, for both layers

Both layers drive the official CLIs as Paseo agents. This is the part that cost a week on the old
foundation, and the rules below are the residue of live failures — they are not preferences.

- **Completion is read from the filesystem**, never from a launcher's report: a role or member is
  finished when its output file is non-empty, is not the stub, and its `.done` sentinel exists.
- **Every role and member uses a non-interactive permission mode.** The loop uses
  `bypassPermissions` for its Claude roles, while provider-specific role and seat configurations
  select their own non-interactive modes. The per-stage auto-approver was removed because a stalled
  approver could silently halt a run.
- **`permission` is a named failure, not a wait state.** If `paseo run` still reports a permission
  request, the transport gives the agent a short grace window and then records
  `blocked_on_permission`; no driver or approver waits indefinitely for it.
- **Working directory, reviews, diff, and cleanliness are the boundary.** Agents run in the
  configured working directory, and those structural checks constrain what reaches the repository;
  there is no allow-list or approver granting individual tool requests.
- **Launches never cross a command line.** Every launch — fast or not — rides the payload-file
  bridge: the prompt travels in a mode-0600 payload file, the bridge child is spawned shell:false
  through Paseo's own runtime, and the daemon creates the agent in-process. The CLI launch path was
  retired as the root cause of a family of failures: `shell: true` concatenation once delivered a
  bare judgement id as an entire member prompt, a real dispatch was refused at 2056 characters, and
  a '%' in ordinary prose refused a whole stage. The remaining CLI vectors (inspect, archive,
  workspace ls, label probes) are machine-generated, still cross cmd.exe, and stay quoted by the
  transport; the argument guard itself now stands at exactly two sites, both in the role runner,
  where caller-shaped values still reach a vector. Everywhere else the protection is at entry:
  a '%' or newline in a directory or project name is refused before any vector is built.
  Prompts stay single-line by construction as a style invariant (greppable logs, byte-comparable
  seats); the launch-time newline refusal that used to enforce it is retired with the CLI path.
- **Never relaunch a worker whose output is already sealed.** A relaunch that skipped this check
  destroyed finished evidence.
- **Restart is one action followed by a fresh look, never a timer.**
- **A worker must be able to verify where its instructions came from** — the dispatch names an
  installed skill and points at a file; it never pastes a protocol. A pasted protocol has been
  refused as prompt injection where an installed one was accepted.

## Status

| Piece | State |
|---|---|
| Committee protocol | **proven** — j002 ran D1 → R1 → R2 → converged verdict on a real question |
| Committee transport on Paseo | **proven** — concurrent seats, blinding held through disclosure |
| Evidence manifest | **proven** — the gate fired correctly on a real mid-judgement change and stopped j001 |
| Cross-critique (R2) | **proven** — one member moved and named what moved it |
| Committee failure paths | **proven** — relaunch refusal, disclosure refusal, procedural error file |
| Argument-vector guard | **retired for launches, kept for CLI operations** — every launch rides the payload-file bridge; the shared guard still fronts inspect/archive/ls vectors, and the tests forbid it from ever standing in front of a launch again |
| R3 | not run |
| Orchestration roles | **proven** — run 001: finder → implementer → reviewer → cross-review → merge |
| Cross-verification | **proven** — the recorded run used two providers; each reviewer ran the tests itself |
| Worktree isolation | **proven**, after it was found broken: an absolute repo path in the prompt sent the implementer to the main checkout |
| Failed merge → diagnose → reimplement | **proven** — run 002, on a conflict that genuinely needed judgement |
| Escalation edge | designed; the file contract exists, nothing has produced one yet |
| Loop driver | **proven** — five live chains; the last three shipped merged code unattended |
| Silent-failure guard | **built** — four test suites over real captured CLI output, `node ~/.committee/tests/run-all.mjs` |
| Label-scoped recovery and duplicate guards | **implemented** — `paseo ls --label` is AND, and nonce reservations keep the driver, committee, and role runner from crossing generations |
| Permission handling | **implemented** — roles use non-interactive modes; a persistent permission request becomes `blocked_on_permission` after a short grace window |

Two real defects in the committee's own machinery were found and fixed while it was being built:
`winQuote` does not neutralise `%`, so a judgement directory containing a `%VAR%` pair would have
launched members in the wrong directory silently; and the round-2 document labelled excerpt blocks
relative to the reader, which is false in a byte-identical document. Both are fixed, and neither is
credited to a judgement here. This paragraph used to credit one, and the timestamps refute it; the
refutation is recorded in the provenance section of `test-runners.mjs`, which now also enforces it.
A pedigree nobody can check is worse than none — it makes a decision look taken when nobody took
it, which is how the 2000-character ceiling survived unexamined for as long as it did.

## Decisions taken

| Question | Decision |
|---|---|
| Automation | **Full.** No human gate on a merge, an escalation, or a decision. A human reads the record afterwards. |
| Worktree granularity | **One per task**, with its own branch. |
| Who merges | **The orchestrator**, after review and cross-verification pass. |
| Orchestrator editing code | **Never.** Git operations and reading only. A failed merge is diagnosed by the orchestrator and resolved by a fresh implementer. |
| Escalation authority | **The orchestrator alone.** No human approval, in either direction. |
| Chain cap | **The same question never escalates twice.** A repeat is decided by the orchestrator and recorded. |
| Imperfect verdict | **Proceed anyway** on the orchestrator's judgement, recorded in `decisions.md`. |
| Check mode | **Stays in the committee.** A `needs-evidence` check writes `jNNN-check-result.md` beside the handoff and seeds the next D1. No orchestration run directory. |

## Tests

`node ~/.committee/tests/run-all.mjs` — four suites, no agents spawned, no tokens spent. Run it
after touching the transport library, a runner, or the driver.

| Suite | What it holds |
|---|---|
| `test-transport` | the shared library, against **real captured CLI output** in `fixtures-paseo/` |
| `test-runners` | the prompt and completion logic lifted out of the three runners' own source |
| `test-escalation-brake` | the repeat-question detector, against real escalation files |
| `test-reopen` | the chain loop itself, with the two agent spawns stubbed |

The fixtures matter more than the count. A parser bug lived here for hours doing damage while
nothing raised an error, and it survived precisely because every check that could have caught it
would have used hand-written JSON of the shape the author already had in mind. `paseo inspect --json`
is nested four levels deep and answers for a missing agent with a valid `{"error":...}` object;
neither is something you invent. Recapture the fixtures when the CLI changes.

## Still open

1. **A live escalation.** The reopen path is verified deterministically — an escalation opens a
   second judgement, seeds its arbiter, and a repeat is refused — but no real orchestrator has yet
   chosen to escalate. Across five live chains the committee settled every question it was given,
   including one whose problem statement made a false claim about the code that it caught in D1.
   That is the design working; it also means the repeat-question detector has never fired for real.
2. **What the record has to contain to be auditable after the fact.** With no gate during the run,
   `decisions.md` is the only place a wrong turn becomes visible. Whether its current shape is
   enough to reconstruct why a run did what it did is untested.
