---
name: arbiter-loop
description: >-
  Run a problem all the way through: committee decides, orchestration builds, and an escalation
  reopens the committee — unattended, until something ships or a brake fires.
user-invocable: true
---

# Arbiter loop

Run `/arbiter-loop <problem>`. The name is not `/loop`: that one is taken by Claude Code's own
recurring-interval skill.

The loop joins the two halves that already exist. The committee decides *what is right*;
orchestration makes it real; an escalation sends a question that turned out to be a decision back
to the committee. It runs to completion with **nobody in the middle** — no approval gate on a
merge, an escalation, or a decision.

```
problem file
     │
     ▼
┌──────────────┐   verdict        ┌────────────────┐   shipped   ┌──────┐
│  committee   │─────────────────▶│ orchestration  │────────────▶│ done │
│  (arbiter)   │                  │ (orchestrator) │             └──────┘
└──────┬───────┘                  └───────┬────────┘
       ▲                                  │ escalated
       │                                  │
       └──────────────────────────────────┘
              only if the question is new
```

## What the driver does, and what it does not

`loop-run.mjs` spawns two kinds of agent and reads files between them. It makes **no judgements**:
every decision belongs to the arbiter or the orchestrator. The driver decides only when to stop,
and it decides that from files on disk — never from what an agent says about itself.

```text
node LOOP --detach --problem <file> --repo <path> [--project <name>]
          [--max-judgements 3] [--judgement-timeout 60m] [--run-timeout 90m]
```

`LOOP` is whichever exists: `~/.claude/skills/arbiter-loop/loop-run.mjs` or the same path under
`~/.codex/skills/`.

**Use `--detach` whenever a person or an agent starts the chain.** Without it the driver runs as a
child of whatever launched it, and a chain outlives its launcher: run from a chat, it is a shell
command of that agent's session and dies when the session does. That happened — an agent was
archived mid-run and the driver went with it, after the finder and both implementers had finished
and before any review, leaving a run with no outcome. `--detach` validates the arguments, re-launches
this script as a process of its own, and returns immediately:

```json
{ "result": "detached", "pid": 31084, "log": "<problem file>.log" }
```

Report the log path to whoever started the chain. A detached process has nowhere else to say that it
failed, and the chain log inside the judgement directory only exists once the chain gets that far.
Omit `--detach` only when something else already owns the process for its whole life — a test
harness, or a wrapper that intends to block.

The problem file is prose: what is wrong, what you want, what you already know. It becomes the
arbiter's input for D1. Write it as if for a colleague who has not seen the code.

## The stages

**1. Committee.** The driver creates `judgement-NNN`, spawns an arbiter with the committee skill,
and waits for exactly one terminal file. Then:

| Terminal file | What the driver does |
| ------------- | -------------------- |
| `verdict.md` | hand it to orchestration |
| `verdict-handoff.md` (`needs-evidence`) | seed the next judgement with it — the check stays inside the committee |
| `error.md` | stop; the machinery failed or a human ended it |

**2. Orchestration.** The driver creates `run-NNN`, spawns an orchestrator with the orchestration
skill and the verdict path, and waits for exactly one `outcome.md`. Then:

| Status | What the driver does |
| ------ | -------------------- |
| `shipped` | stop — the work is merged |
| `escalated` | read the question and go back to the committee, **if the question is new** |
| `failed-procedural`, `stopped` | stop |

**3. Back to the committee.** The escalation file seeds the next judgement. The new arbiter writes
its own D1 from it rather than inheriting the orchestrator's framing.

## The brakes

Nothing here waits for a human, so the brakes are structural.

- **The same question never goes to the committee twice.** The driver passes the orchestrator every
  question already escalated in this chain and tells it to decide those itself. If the orchestrator
  escalates one anyway, the driver refuses to open a judgement for it and stops. A committee that
  has already answered a question will answer it the same way; asking again spends a judgement and
  returns to the same place.
- **Question matching errs toward "same".** Two questions match on loose word overlap, not exact
  text. A false match costs one orchestrator decision; a false miss costs a whole judgement and
  risks the ping-pong the brake exists to prevent.
- **A judgement cap**, three by default. Reaching it stops the chain.
- **Most forks never escalate at all.** The orchestration skill decides technology choices, naming,
  decomposition, and anything else that does not change what the verdict asked for.

## Where things land

```text
<Documents>/Committee/<project>/judgement-001/ …    decisions
<Documents>/Committee/<project>/chain-YYYY-MM-DD.md every step, appended as it happens
<Documents>/Orchestration/<project>/run-001/ …      facts and code
```

The chain is reconstructed from the artifacts: a run's `source-verdict.md` names the judgement it
came from, and a judgement seeded by an escalation names that file. The chain log is for a human
reading afterwards, not a source of truth.

## Configuration

`~/.committee/loop.json`, optional — both roles default to claude/opus-5 at high effort:

```json
{
  "arbiter":      { "provider": "claude", "model": "claude-opus-5", "thinking": "high", "mode": "bypassPermissions" },
  "orchestrator": { "provider": "claude", "model": "claude-opus-5", "thinking": "high", "mode": "bypassPermissions" }
}
```

Seats and roles are configured separately, in `~/.committee/seats.json` and `roles.json`. The loop
does not touch either: the arbiter reads neither, and the orchestrator reads only roles.

## Rules the driver enforces itself

- **Completion is a file.** A stage is finished when its terminal file exists.
- **Idle is not finished.** An arbiter that starts a committee round in the background ends its turn
  to wait for it, and is idle — correctly — for the whole round. Reading idle as "stopped without
  producing anything" failed a live chain seventy-five seconds in, while the judgement it gave up on
  went on to complete a full verdict. Idle only counts alongside a stage directory that has stopped
  changing, because a file appearing is what progress actually looks like.
- **Every role runs non-interactively.** The loop config uses `bypassPermissions`, and the committee
  and orchestration role configs use modes that do not prompt. The per-stage auto-approver was
  removed because a stalled approver could silently halt a run.
- **`paseo run` permission is a named failure.** If an agent reaches `permission` anyway, the
  transport gives it a short grace window and then records `blocked_on_permission`; the driver does
  not wait indefinitely for an approver or fence the state as healthy.
- **Every argument is guarded** by the shared transport before any spawn: no newlines, no `%` on
  Windows, nothing over the command-line budget.
- **Nested runners never share a label set.** The driver's agents carry `chain`/`stage`; committee
  members carry `judgement`/`seat`/`round`; orchestration roles carry `run`/`role`/`task`. An outer
  runner's label sweep must never find an inner runner's agent, or it will refuse its own launch as a duplicate.
  `paseo ls --label` is AND, which is what makes this hold.
- **Structural controls are the boundary.** An agent is constrained by its working directory, the
  reviews, the diff, and the repository cleanliness gate; there is no allow-list or approver standing
  between a worker and a tool request.
- **Agents are told nobody is watching.** Both prompts say so explicitly, because a guide that
  permits asking the user will otherwise stall a run that has no user.

## Tests

`node ~/.committee/tests/run-all.mjs` — four suites, no agents spawned, no tokens spent. Run it
after touching the transport library, a runner, or this driver.

The transport suite runs against **real captured CLI output** rather than hand-written JSON, which
is the point: a parser bug lived here for hours doing damage while nothing raised an error, and it
survived because any check written from imagination would have used the shape its author already
had in mind. `paseo inspect --json` is nested four levels deep and answers for a missing agent with
a valid `{"error":...}` object. Neither is something you invent.

## Status

**Six live chains, the last of them on a real codebase rather than a fixture.** Problem file →
judgement (verdict) → run (finder, implementer in its own worktree, review, independent cross-review
by a different provider, merge) → merged commit, tests green, source checkout untouched until the
merge.

The sixth is the one worth reading. Three committee rounds — the first time R3 has opened on a real
question — with a seat that synthesised test clips and measured rather than argued, dissolving its
own position. The verdict split into two parallel tasks. Four defects then surfaced *after* an
implementer reported its task complete, and two of those were found only by the cross-review, on a
branch the first reviewer had passed as clean. Both tasks cleared on their first rework.

It is also the chain that showed the driver dying with its launcher: an agent archived mid-run took
`loop-run.mjs` with it, which is what `--detach` above now exists to prevent.

Twelve defects have surfaced across these chains and are fixed:

- the finder was never told where the repository is, and reported every file as absent;
- the implementer was never told to commit, so the branch a merge would take stayed empty;
- a rework had nowhere to write: outputs were keyed by task alone, so the second attempt aimed at
  the sealed file it was meant to replace and the runner refused it forever;

- a reviewer was denied the tool it needed to write its own output and deadlocked;
- the per-stage approver was shut down while its agent was still working, stranding it;
- a run that merged its work wrote its status as a markdown heading and was recorded as `unknown`;
- a falsely-reported reviewer failure suppressed the marker that makes the cross-review swap
  providers, which would have voided the independence guarantee silently;
- the permission allow-list stalled runs on tool names nobody had enumerated;
- a JSON parser read from the last brace, so `paseo inspect` returned nothing and two callers
  silently stopped working;
- a reviewer was never told which worktree held the change, and rejected a correct one as absent;
- `idle` was read as finished, failing a chain while its judgement went on to complete;
- the driver died with the agent that launched it, ending a run that had implemented everything and
  reviewed none of it.

Two of them were found by a run's own orchestrator auditing the machinery it was running on. The
rest came from running the thing and looking at what actually happened.

**The reopen path is verified deterministically rather than live.** `test-reopen.mjs` drives the
real `runChain` with stubbed stages: an escalation opens a second judgement, the new arbiter is
seeded with the escalation file and told to write its own D1, a repeated question is refused, a
genuinely different one is allowed, the judgement cap stops the chain, and the log records it all.
Only the two agent spawns are stubbed; every decision the driver makes is production code.

No live chain has escalated yet, and that is the system working rather than a gap: the committee
settled every question it was given, including one whose problem statement made a false claim about
the code that it caught in D1. Escalation is rare by construction.
