---
name: orchestration
description: >-
  Implement a decided plan with a finder, an implementer, and a reviewer, cross-verify the review,
  and escalate back to the committee when the work turns out to need a new judgement.
user-invocable: true
---

# Orchestration

**Status.** Six runs have shipped merged code. Run 001 took a real task from finder through
implementer, reviewer, independent cross-review, and merge, with worktree isolation holding and the
orchestrator editing nothing. Run 002 exercised a real merge conflict: aborted, diagnosed read-only,
resolved by a fresh implementer in its own worktree, re-merged clean. The four after those ran
**unattended under the loop driver** — problem file to merged commit with nobody in the middle.

Still not exercised, in a live run: escalation, the implementer blocker file, and two reviews
disagreeing on what to build (a review-2 overturning a review-1 pass on a defect has happened, and
went to rework). Treat claims about those as design. Two changes of 2026-09-03 are also unproven
live at the time of writing: the orchestrator no longer surveys the repository itself, and every
attempt now gets both reviews before a merge. Escalation being rare is the system working rather
than a gap — the committee has settled every question put to it — but it does mean the path below
is verified deterministically and not in production.

Run `/orchestration <verdict-file or task>`. The committee decides *what* is right; orchestration
makes it real. Where the committee is analysis-only, orchestration writes code — so every rule here
is about keeping that writing bounded, reviewed, and reversible.

## Optional lead-agent skills

For a direct `/orchestration` invocation, read `workflowSkills.orchestration` in
`~/.committee/loop.json` (or `COMMITTEE_HOME/loop.json`); absent switches mean off. Never use
`grill-me` or `grilling` as the Orchestrator, even if an older config has
`workflowSkills.orchestration.grillMe: true`. Do not ask the user questions during implementation
or review; decide and record assumptions if something is unclear. When
`iHaveAdhd` is true, read and follow the installed `i-have-adhd/SKILL.md` for the Orchestrator's
user-facing output only; do not pass it to Finder, Implementers, or Reviewers. It does not add
questions during the run. Do not auto-use `ponytail` as the Orchestrator; honor an explicit user
request for a named `ponytail-*` skill within this no-code role. When `ponytail` is true, pass
`--ponytail` to each Implementer `run-role` call; otherwise do not enable it. Finder and Reviewers
keep their role protocols. When the loop driver launched this run, follow the effective skills
named in its prompt instead of reading this preference.

## Roles

| Role             | Lifetime      | Writes                        | Reads                         |
| ---------------- | ------------- | ----------------------------- | ----------------------------- |
| **Orchestrator** | the whole run | plan, decisions, outcome      | verdict, findings, briefs, results, reviews; the repository only to cross-verify a review or diagnose a merge conflict |
| **Finder**       | one query     | one findings file             | the repository, read-only     |
| **Implementer**  | one task      | code in its worktree, result  | repo, findings, task brief    |
| **Reviewer**     | one review    | one review file               | the diff, the brief, findings |

The Orchestrator is the session where `/orchestration` is invoked. It never writes code itself and
never reviews its own implementer's work alone — that is what the reviewer and the cross-check are
for.

Roles are spawned fresh per unit of work. A finder that answered one query does not answer the
next; an implementer that finished a task does not take another. The reason is the same one the
committee learned: a role that carries a conversation defends what it already did.

## The graph

```
                    committee verdict
                           │
                           ▼
                   ┌───────────────┐
        ┌─────────▶│  Orchestrator │◀────────────┐
        │          └───────┬───────┘             │
        │                  │ 1. what exists?     │ 5. both reviews 
        │                  ▼                     │
        │            ┌──────────┐                │
        │       ┌───▶│  Finder  │────────┐       │
        │       │    └──────────┘        │       │
        │       │ 3. "find me X"         │ 2. findings
        │       │                        ▼       │
        │       │              ┌──────────────┐  │
        │       └──────────────│ Implementer  │  │
        │                      └──────┬───────┘  │
        │                             │ 4. diff  │
        │                             ▼          │
        │                       ┌──────────┐     │
        │                       │ Reviewer │─────┘
        │                       └──────────┘
        │
        │  6. orchestrator cross-verifies the review
        │     └─ defect confirmed → rework brief back to a fresh Implementer,
        │        same worktree, same branch, then reviewed again
        │  7. still blocked, or a real decision appears
        ▼
   new committee judgement
```

Three edges matter more than they look:

- **Finder → Implementer directly.** Findings go to whoever needs them. An implementer that
  discovers mid-task that it does not know where something lives asks the finder itself, without a
  round trip through the orchestrator. The orchestrator sees the findings file afterwards; it is
  not a gate.
- **Reviewer → Orchestrator → cross-verify.** A review is a claim, not a fact. The orchestrator
  does not accept it and move on; it checks the claim independently before acting on it. See below.
- **Orchestrator → Implementer again.** A confirmed defect goes back as a rework brief and the fix
  is reviewed like any other change. A task is finished when a review passes, not when an
  implementer reports it is done.

**The orchestrator never surveys the repository.** "What exists", "where does X live", "does the
verdict's premise hold in the code" — each of those is a finder query, and the orchestrator reads
the findings file, not the files. It opens repository files for two purposes only: to cross-verify
a review claim mechanically (run the test the review names, read the diff it names), and to read
the conflicting hunks of a merge it has just aborted. The reason is
cost and context: the orchestrator runs on the most expensive model with the longest life, and the
run-002 orchestrator that read forty files itself before dispatching anything spent its own context
on work a finder does for a fraction of the price.

## Writing a task brief

The brief is the orchestrator's real output. A role is fresh, reads nothing of the conversation
that produced it, and knows only what the brief says.

**Start with a one-line heading that names the work.** `# Patching UI`, `# Port The Docx Walk` —
a few words in Title Case, no task id. The runner lifts that heading into the task's sidebar
workspace title, `Orchestration - 001 - T001 (Patching UI)`, so a person can tell tasks apart at a
glance. A brief without one still runs; its workspace is just titled by number.

**Carry context, not procedure.** Say what is wrong, what should be true afterward, what you
already ruled out. State the goal and the constraints and let the role plan; prescriptive
step-by-step briefs measurably lower output quality on current models.

**Name the files.** A role with specific paths goes straight to the code; a role with a vague brief
searches the repository, and searching is what exhausts a context window. This binds sooner than it
looks — a Codex role runs at 256k against Claude's 1M, and `roles.json` puts Codex on finder and
implementer by default. **If you cannot name the files, that is a finder query, not a guess**: send
the finder first and write the real brief from its findings file.

**Include the definition of done.** Which tests must pass, what must not break, what the diff should
not touch. A reviewer reads the brief too, and cannot judge "done" against a brief that never said.

**Never tell a role to verify or double-check its own work.** Verification belongs to the reviewer
and then to the orchestrator's cross-check — that separation is the whole point of the graph above.
Current models already self-check without being asked, and the instruction buys over-verification
rather than correctness.

**Size a task by its diff, not by its difficulty.** The orchestrator cannot do anything itself, so
the question is never whether to delegate, only how to cut the work. Split when two pieces are
genuinely independent — start them both rather than serializing — and keep one task to one
coherent change, because one task is one worktree, one review, and one merge.

## Cross-verification: why the reviewer is not the last word

A single reviewer reading a diff produced by one implementer shares too much with it: the same
brief, the same framing, often the same model family. Accepting its verdict unchecked is the same
autocorrelation problem the committee exists to break, moved downstream.

So: **the reviewer reports to the orchestrator, and the orchestrator verifies the report before
acting on it.** Verification is mechanical first, independent second.

1. **Mechanical.** Every review claim must be checkable. A claim that a test fails is checked by
   running the test. A claim that a file changed is checked by reading the diff. The orchestrator
   runs those checks itself. A claim it cannot check mechanically is not yet a finding. A claim
   about what a page shows is checked in the browser: the orchestrator and every role have the
   Playwright MCP tools (`mcp__playwright__browser_*`, headless Edge), so "nobody had a browser"
   is no longer a reason to leave the UI untested.
2. **Independent — every attempt, no exceptions.** Once review-1 is sealed, the orchestrator
   spawns the `--independent` cross-review in a fresh reviewer session, with its own output and
   the same diff and brief. The role protocol tells it not to read review-1; this is an instruction,
   not filesystem isolation. It may use the same provider and model, though that can make the
   conclusions more correlated. Two separate reviews that agree are evidence; one review is an
   opinion. The orchestrator does not decide that a second review is unnecessary — a run whose
   every review claim was "mechanically checkable" merged on one review that way, and this rule
   exists so that the judgement is never the orchestrator's alone. The driver checks the files
   afterwards and logs any task that shipped without a sealed review-2.

That includes an attempt review-1 rejected: spawn review-2 anyway, then cross-verify both before
writing the rework brief.

**A task merges only when both reviews of its latest attempt accept and the mechanical checks
pass.** A rejection blocks the merge even when the orchestrator cannot reproduce it: the
orchestrator never overrides a review on its own judgement. Put what was tried into the rework
brief — the implementer either fixes the point or shows it does not exist — and let the next
attempt's two reviews settle it. If the two reviews disagree on a point that changes what to build,
that point is a committee question, not an orchestration question: escalate it rather than picking
a side.

## When a review finds a defect: rework, then review again

A review that rejects is not the end of the task. It is one turn of a loop that runs until the work
is clean or a brake fires:

```
implementer ──▶ reviewer ──▶ independent reviewer ──▶ orchestrator (cross-verify)
     ▲                                                       │
     │              defect confirmed                         │  both accept
     └────────────── rework brief ───────────────────────────┤
                                                             ▼
                                                           merge
```

1. **Cross-verify the defect before acting on it.** A rejection is a claim like any other. Run what
   the review says it ran, so the rework brief can say what reproduces and what does not. A defect
   that does not reproduce still stands as a rejection — the orchestrator does not overrule a
   review alone — but the brief says so plainly, and asks the implementer to fix it or show it is
   absent, so the next attempt's reviews can close it.
2. **Write the rework brief from the diagnosis, not from the complaint.** The reviewer has already
   located the code, shown the failure, and usually named the fix. That material *is* the brief.
   Restate what must be true afterwards and what must not regress; do not re-derive the problem.
3. **The rework implementer works in the same worktree, on the same branch.** Its commit stacks on
   the one being fixed, so the branch stays the unit that gets merged. Call the runner with
   `--repo <the path recorded in tasks/<task>/.worktree>` and **omit `--worktree`** — that flag
   creates a *new* worktree, which would branch from the repository's starting point and silently
   discard the work under review.
4. **Review the rework.** A fix is a code change and earns the same two reviews and cross-verification
   as the change it fixes, at the new attempt number. Nothing merges on the strength of "the
   implementer says it is fixed."

**The brake: three attempts at one defect, never a fourth.** The original implementation and two
reworks are three tries at the same thing; if the reviewer still finds it, stop sending implementers.
At that point the task is wrong, not the implementer — the brief is asking for something the code
cannot do as specified, or two of its requirements conflict. That is a decision, so escalate it to
the committee or record it and stop.

Two reworks rather than one because the first often misreads the diagnosis and the second, given a
sharper brief, lands it. A third adds a turn without adding information: by then the failure is
telling you about the task.

Rework turns are cheap and rejections are ordinary; a task that rejects once and passes on the
second turn is the system working, not a failure worth reporting as one.

## Escalating back to the committee

**The orchestrator decides this alone.** There is no human gate on an escalation and none on the
decision not to escalate. The run is meant to finish without anyone in the middle.

Escalate only when the work has stopped being implementation and become a decision that changes
what to build:

- The implementer reports a blocker that is a design choice the verdict never settled.
- Two independent reviews disagree on something that changes what to build.
- The verdict being implemented rests on a premise the code contradicts.

### Decide it yourself — do not escalate

Most forks are not decisions in this sense. **Decide these and keep going**, recording the choice
in `decisions.md`:

- Technology and library choices the verdict left open.
- How to decompose a function, where to put a file, what to name things.
- Code style, error-handling shape, test structure.
- Any difference whose answer does not change what the verdict asked for.

Also do not escalate a missing fact — that is a finder query — or a flaky test — that is a check.

### One escalation per question, per chain

**The same question never goes to the committee twice.** Before escalating, read the chain's
earlier escalations. When you were launched by the loop driver and your prompt names an
`asked-questions.md`, read that file: it is the complete list, written by the driver before your run
started. If this question, or a materially identical one, has already been sent, do not send it
again. Decide it yourself, record it in `decisions.md` with a note that it was a repeat, and
proceed. The driver checks this against the escalation file you write, so escalating a repeat does
not merely waste a judgement — it stops the chain.

A committee that has already answered a question will answer it the same way; asking again is the
ping-pong that makes a loop infinite, and it is the round-count failure one scale up.

### When the verdict is missing, unclear, or wrong

Proceed anyway, on the orchestrator's own judgement, and record what it decided and why in
`decisions.md`. A verdict that did not converge, that reads ambiguously, or that turns out not to
fit the code is not a reason to stop the run. Stopping is for a machinery failure or a human.

**A run seeded by `source-plan.md` and no verdict is this rule, not a new one.** A chain started
from a plan (`--from-plan`, the loop driver's Route C — invoked from the CLI or a skill, never a
plugin surface) reaches its first run with nothing judged, so every fork the plan leaves open is
decided here and recorded in `decisions.md`. The plan copy is written by the driver, from the bytes
the chain was validated on; read it and never edit it. Escalate only where the work has genuinely
stopped being implementation -- that escalation opens the chain's first committee, and the
committee is handed the escalated question rather than the plan. If a later run carries both a
verdict and a `source-plan.md`, the plan is still the standing work and the verdict settles one
question inside it.

### Writing the escalation

`escalation-NNN.md` names: what was being implemented, what stopped it, what the orchestrator
already checked and ruled out, and **the single question the committee must answer**. Write the
question so a later run can recognise it as already-asked.

That file is the seed for the new judgement's D1 — it is not itself a D1, and the orchestrator does
not write the committee's document.

## Worktrees and merging

**One task = one worktree = one branch.** A worktree is a second working directory sharing the
repository's `.git` with one branch checked out; two implementers working at once need two
directories whose files cannot collide, so worktree granularity and branch granularity are the same
decision. The first implementer launch names both the worktree and branch `rNNN-tNNN`, where `NNN`
is the zero-padded run number and the task is `tNNN`. Per task, not per run. In Paseo that worktree
is a workspace of its own, titled `Orchestration - NNN - TNNN (<brief heading>)` and filed under
the repository's project beside the run's workspace (`Orchestration - NNN`) — the title, not the
branch name, is what the sidebar shows.

The orchestrator decides that division before dispatching anything: which tasks are independent
enough to run in parallel, and which must be sequential because they touch the same files. Getting
this wrong is expensive in a way review cannot catch — two implementers editing one file produce a
conflict nobody asked for.

**The orchestrator merges, after the review and its cross-verification pass.** This is one of the
few actions it takes on the repository itself, and it is deliberate: the run is meant to complete
without a human in the middle.

### Cleanup after a successful merge

After a task's merge succeeds, and after its sealed result, both passed reviews, merge commit, and
`.workspace.json` record exist, run the cleanup mode immediately:

```text
node RUNNER --dir RUNDIR --run N --cleanup-task --task tNNN --repo <repo>
```

This mode spawns no agent and, by default, **deletes nothing**. The task's worktree, branch, and
workspace stay after the merge, so the sidebar keeps one row per finished task; the operator
archives them by hand when they are no longer wanted. What cleanup does is verify that the recorded
branch is merged into the repository's `HEAD` and write that into `.workspace.json` as the
`cleanup` record the outcome's `Leftovers` block reads.

The cleanup result is one of:

- `kept`: the branch is merged and the keep record was written during this invocation. It carries
  `worktreeMissing: true` when the recorded worktree directory is no longer on disk; note that in
  `Leftovers` with reason `worktreeMissing`.
- `already-kept`: the keep record already existed; nothing changed.
- `already-clean`: an earlier `--archive` already deleted the worktree and branch; nothing to keep.
- `refused`: cleanup stopped, with a named `reason`. `branch_not_merged` means cleanup was invoked
  too early — the branch is not yet merged into `HEAD`; merge first, then rerun. Other reasons are
  `workspace_record_missing`, `workspace_record_unreadable`, `workspace_record_incomplete`,
  `branch_merge_check_failed`, and `cleanup_record_failed`.

`--cleanup-task --archive` is the explicit reclaim: it archives the recorded workspace, runs
`git worktree prune` in `<repo>`, and deletes the branch with the safe `git branch -d`, recording
the `archive`, `prune`, and `branch` phases so a process death between phases can be resumed. Its
results are `cleaned`, `already-clean`, or `refused` with `agent_alive` (a recorded agent is still
alive — never stop an agent to clean it), `branch_not_merged`, `workspace_archive_failed`,
`worktree_prune_failed`, `branch_delete_failed`, or `cleanup_record_failed`, and a successful
response can carry `lingeringCwd: true` when the worktree path still exists. Nothing in the
protocol calls `--archive`; it is there for a person who wants the disk back.

For every `refused` result, leave the resources in place and record the result, phase statuses,
and reason in `Leftovers`. Before writing `outcome.md`, perform a run-level sweep: rerun cleanup for
every merged task whose recorded result is not `kept` or `already-kept` (or, if `--archive` was
used, `cleaned` or `already-clean`). Tasks in runs ending `escalated`, `failed-procedural`, or
`stopped` that were not merged deliberately keep their worktrees and unmerged branches as evidence;
name those tasks in the outcome instead of sweeping them away.

### The orchestrator never edits a file

This is absolute and it is what keeps merging safe. The orchestrator runs git operations — create
worktree, merge, abort a merge, read a diff — and never changes a line of content. Not to fix a
conflict, not to correct a typo, not to make a test pass, not "while I'm here".

So when a merge fails:

1. **Abort the merge.** Leave the target branch exactly as it was.
2. **Diagnose it.** Which files conflict, which hunks, and what the two sides each intend. This is
   reading, which the orchestrator may do freely.
3. **Send it back to the implementer** as a new task whose brief *is* the diagnosis: the conflicting
   files and hunks, what the other side changed and why, and what a correct resolution must
   preserve. A fresh implementer resolves it in its worktree.
4. **Re-review and re-merge.** A conflict resolution is a code change and gets the same two reviews and
   cross-verification as any other.

The orchestrator diagnosing and the implementer resolving is not ceremony. An orchestrator that
edits code becomes an unreviewed author, and its edits are the one class of change nothing in this
system checks.

## Run directory

```text
<Documents>/Orchestration/<repo-name>/run-001/
  run.md                    append-only: plan, status, what happened
  source-verdict.md         copy of the committee verdict that seeded this run
  source-plan.md            driver-written: the plan that seeded a run with no committee verdict
  asked-questions.md        driver-written: questions already escalated in this chain, if any
  findings/
    f001-<slug>.md          one finder query, one file
  tasks/
    t001/
      brief.md              orchestrator's task for the implementer
      result.md             implementer's report
      .worktree             runner-recorded checkout path
      .workspace.json       runner-owned workspace, branch, agent, and cleanup record
      agent-<role>.log      a reaped agent's transcript, saved before its runtime was reclaimed
      blocker.md            optional: implementer stopped and why
      review-1.md           reviewer
      review-2.md           independent cross-review, every attempt (review-2-aN.md for reworks)
  decisions.md              downstream choices the orchestrator made
  escalation-001.md         optional: the question sent back to committee
  outcome.md                exactly one terminal file
```

The run directory lives outside the worktree, for the same reason the judgement directory does:
history survives the worktree, and the repository cleanliness check needs no exception.

Number runs as max plus one and never reuse a number. Creating the run folder is the lock.

## Terminal outcomes

Exactly one `outcome.md`. Its **first line after the title must be exactly `status: <value>`** — a
bare lowercase line, no heading, no bold, no backticks. Anything reading the run mechanically keys
on that line; a live run wrote `## Status: \`shipped\`` instead and was recorded as `unknown`,
turning a successful run into a stopped chain. Restate it prettily below if you like, never instead.

The value is one of:

| Status                | Meaning                                                                 |
| --------------------- | ----------------------------------------------------------------------- |
| `shipped`             | Implemented, reviewed, cross-verified, and **merged** by the orchestrator. Names the branch and the merge commit. |
| `escalated`           | Stopped because the work turned out to need a decision the verdict never settled; names the escalation file. |
| `failed-procedural`   | The machinery failed — a role could not start, a file was lost.         |
| `stopped`             | A human ended the run.                                                  |

A run is expected to reach `shipped` or `escalated` without anyone intervening. `stopped` exists for
a human who chooses to step in, not for one the run waits on.

`escalated` is a successful orchestration, not a failure. Finding out that a plan cannot be built
as written is the loop working.

`shipped` requires that cleanup was attempted and its result recorded for every merged task; it
does not require every cleanup attempt to succeed. A refused cleanup belongs in `Leftovers`, not in
the `failed-procedural` status. Reserve `failed-procedural` for a missing or lost record that leaves
the state of a task unknowable. The chain driver maps every status other than `shipped` and
`escalated` to a stopped chain. Therefore cleanup refusal on an otherwise merged run must be
reported as `shipped` with `Leftovers`, never as `failed-procedural` or `stopped`; use `escalated`
only when work genuinely needs a new committee decision.

## Leftovers

Every `outcome.md` must contain this block, even when it is empty. The block is one fenced JSON
object with a `tasks` array. Add exactly one entry for every task whose cleanup did not end
`kept` or `already-kept` (or, under `--archive`, `cleaned` or `already-clean`), and for every task
deliberately retained unmerged, carrying the task id, branch, recorded worktree path, workspace
identity, all three cleanup phase outcomes, and a named reason. A merged task whose worktree was
kept is the normal case, not a leftover:

```json
{
  "tasks": [
    {
      "task": "t001",
      "branch": "r001-t001",
      "worktree": "<recorded cwd>",
      "workspaceId": "<recorded workspace id>",
      "phases": { "archive": null, "prune": null, "branch": null },
      "reason": "branch_not_merged"
    }
  ]
}
```

For an empty run, the block is:

```json
{"tasks":[]}
```

Copy each phase's `status` from the cleanup response and
use JSON `null` when that phase has no record — which is every phase of a keep-mode refusal, as
above; only `--archive` produces `archived`, `pruned`, `deleted`, or a phase failure. Keep the required identity/path keys with JSON
`null` when a missing or unreadable record cannot supply them, and use
`workspace_record_missing`, `workspace_record_unreadable`, or `workspace_record_incomplete` as the
reason. Use the runner's named
refusal reason, such as
`agent_alive` or `branch_not_merged`; for a deliberately retained unmerged task, use the terminal
status (`escalated`, `failed-procedural`, or `stopped`) as its reason. Under `--archive`, a
`lingeringCwd: true` result is also a `Leftovers` entry with reason `lingeringCwd`. The fixed
first-line `status:` contract is unchanged: this block makes a `shipped` run's remaining cleanup
state explicit and machine-readable.

## Running roles

The orchestrator never runs the agent CLI itself. It calls the runner, which reads
`~/.committee/roles.json`, resolves each role's provider and model, and returns only role-level
answers:

Finder, implementer, and reviewer have no default working-time limit. Pass `--timeout <duration>`
to a runner call only when that role needs an explicit deadline. Launch, permission, idle, and
memory safeguards still apply.

```text
node RUNNER --dir RUNDIR --run 1 --role finder      --task f001 --brief findings/f001-auth.brief.md
node RUNNER --dir RUNDIR --run 1 --role implementer --task t001 --brief tasks/t001/brief.md --repo <repo> --worktree
node RUNNER --dir RUNDIR --run 1 --role reviewer    --task t001 --brief tasks/t001/brief.md
node RUNNER --dir RUNDIR --run 1 --role reviewer    --task t001 --brief tasks/t001/brief.md --independent

# after a successful merge: record it; the worktree, branch, and workspace stay in the sidebar
node RUNNER --dir RUNDIR --run 1 --cleanup-task --task t001 --repo <repo>
# (a person reclaiming the disk adds --archive; the protocol never does)

# rework after a confirmed defect: the recorded worktree as --repo, no --worktree, next attempt
node RUNNER --dir RUNDIR --run 1 --role implementer --task t001 --brief tasks/t001/rework-1.md \
            --repo "$(cat RUNDIR/tasks/t001/.worktree)" --attempt 2
node RUNNER --dir RUNDIR --run 1 --role reviewer    --task t001 --brief tasks/t001/rework-1.md --attempt 2
# both reviews again, at the new attempt number
node RUNNER --dir RUNDIR --run 1 --role reviewer    --task t001 --brief tasks/t001/rework-1.md --attempt 2 --independent
```

On the first implementer launch, the runner passes `--worktree-slug rNNN-tNNN`,
`--new-branch rNNN-tNNN`, and `--new-workspace worktree`, then records the launch identity in
`tasks/<task>/.workspace.json`. That sidecar is the only durable workspace identity; do not
hand-edit it. The `.worktree` file remains the recorded path used by the rework command.

**`--attempt` is what lets the loop turn.** Outputs are keyed by it — attempt 1 writes `result.md`
and `review-1.md`, attempt 2 writes `result-a2.md` and `review-1-a2.md`. Without it a rework aims at
the sealed file it is meant to replace, and the runner refuses it as `alreadyComplete` — correctly,
since relaunching a sealed result has destroyed work before. Every attempt therefore survives, which
is also how the three-attempt brake stays checkable afterwards.

`--worktree` and `--repo` are not interchangeable. `--repo` says *where the implementer works*;
`--worktree` additionally asks Paseo for a **new** checkout branched from that repository. A rework
passes the first and omits the second, because the branch it must build on already exists and a
fresh worktree would start again from the repository's starting point. Treat `--worktree` and
`--attempt > 1` as mutually exclusive dispatch modes: the former creates the first checkout, while
the latter reuses the recorded one. On a rework the runner reads `.workspace.json` and adds
`--workspace <recorded id>` automatically. This explicit workspace is necessary because a bare
`--cwd` can lose to the caller workspace when the role is launched agent-scoped; the recorded id
keeps the rework on the original worktree.

`RUNNER` is whichever of these exists:

- `~/.claude/skills/orchestration/run-role.mjs`
- `~/.codex/skills/orchestration/run-role.mjs`

Unlike the committee, orchestration is **not blinded**. Knowing which model wrote a result is
useful for the Orchestrator's judgement. `--independent` creates a fresh reviewer session with a
separate `review-2` output, even when its selected provider and model match review-1. The reviewer
protocol forbids reading the other review, but it does not enforce filesystem isolation. Using a
different model or provider can make the opinions less correlated.

Each role in `~/.committee/roles.json` may set `fast` to a boolean; absent means off. The reviewer
also has `independentFast`, which is read separately for the Cross-review slot and never
inherits `reviewer.fast`. A present non-boolean in `fast` or `independentFast` is refused before
reservation or launch as `roles_config_invalid`.

Every role — fast or not — launches through the payload-file bridge: the role prompt travels in a
payload file and never crosses a shell or a command line, and `fast` rides the payload as a feature
flag on the create request rather than choosing a launch path. The old launch refusals
`argument_contains_newline`, `argument_contains_percent`, and `command_line_too_long` no longer
occur for launches; they still guard the CLI vectors that remain (inspect, workspace ls/create/archive). A
bridge failure is a named failure with no silent fallback to the CLI, so any role can refuse with
`fast_bridge_*`, `fast_creation_rejected`, `fast_workspace_*`, `fast_payload_invalid`,
`paseo_cli_missing`, or `paseo_runtime_*` — the `fast_` prefix on those reasons is a
wire-compatibility artifact, not a sign the role was configured fast. A role with `fast: true` can
additionally refuse with `fast_mode_unsupported`, `fast_mode_unsupported_provider`,
`fast_mode_unsupported_model`, or `fast_mode_capability_unanswerable`; the capability probe runs
only for fast roles. The bridge returns the workspace identity in its result, so implementer
worktree launches record `.workspace.json` without parsing any CLI preamble.

A role can also refuse before the launch for **memory**: `memory_low`, `memory_brake_held`,
`memory_floor_unreachable`, or `memory_limit_invalid`. **A `memory_low` refusal is not a reason to
retry.** No agent was created; the machine is full, and dispatching a replacement beside the
runtimes already resident is the death spiral that froze a machine — 83 of one run's 200 agents
were retries. Wait for running roles to finish, or reduce how many you dispatch at once.
`memory_brake_held` means the operator is holding launches; the other two are misconfiguration and
want a person. A refused launch releases its reservation, so the same dispatch can be reissued later
without `alreadyRunning`.

### The runtime reaper

A Paseo agent that finishes its turn goes idle and **its runtime process stays resident**. The
runner reclaims them at two points, both on by default:

- **A rework supersedes.** When `--attempt N` launches, the runner deletes every recorded agent of
  attempts 1..N-1 of that task — the implementer and both reviewers — before the replacement is
  created, so peak memory never holds the superseded attempt and its replacement at once.
- **A merged task.** `--cleanup-task` reaps every attempt of a task once the cleanup result says the
  branch merged (`kept`, `already-kept`, `cleaned`, `already-clean`).

An agent is deleted only when it is finished **by this runner's own definition of finished**, which
is the one `awaitCompletion` already uses and nothing weaker:

1. its status is explicitly terminal — an unreadable status counts as alive; **and**
2. either its own output file is sealed (non-empty, past the stub, `.done` beside it), or its task
   directory and `findings/` have gone unwritten for ten minutes.

The second condition is the same *shape* as the idle-plus-no-progress test `awaitCompletion`
settles on, and uses the same ten-minute constant, but it is not the same reading: `awaitCompletion`
watches the whole run directory where this watches only the task's corner of it. It is also close to
dead in practice, because the runner writes into that directory just before every reap. Sealed
output is what actually retires an agent; treat the quiet branch as a floor, not a promise.

Note what this leaves resident on purpose. "Terminal" means a status in the replaceable set —
`idle`, `closed`, `complete`, `completed`, `archived`. A role that **errored** is not in that set,
reads as alive, and is never reaped, so the wreckage of a failed attempt survives the run that
retried it. That is the conservative direction and it is the one chosen deliberately, but it means
the reaper reclaims successful work, not failures: the memory brake, not the reaper, is what stands
between a run of failing attempts and the machine.

`idle` alone is never enough. An agent that starts a background command and ends its turn to wait
for it reports idle for the whole of that command, so idle-means-dead would delete a working agent —
and a retry issued because the previous attempt *timed out* is exactly the case where the
predecessor may still be running. Anything uncertain is **skipped** with its record left intact, and
a later pass picks it up; leaving a runtime resident costs memory, deleting a working agent costs
work that cannot be recovered.

Each transcript is written to `tasks/<task>/agent-<role>.log` before the delete, because
`paseo delete` is a hard delete that takes the chat with it, and a failed export blocks its own
delete. Both passes report a `reap` block of counters and named skips (`alive`,
`liveness_unreadable`, `not_finished`) in the runner's JSON result, and neither can fail a dispatch
or change a cleanup outcome.

Configure it with an optional top-level `reap` object in `roles.json` —
`{"onRetry": true, "onTaskComplete": true, "exportLogs": true}` — where absent means all three ON,
`"reap": false` turns everything off, and a malformed value stays ON and names itself in the result
rather than silently disabling the guard. `ARBITER_REAP=off` is the panic switch and needs no edit
to the operator's config.

## Rules carried over from the committee

These were paid for in live failures. They apply unchanged.

- **Completion is read from the filesystem, never from a launcher's report.** A role is finished
  when its output file exists, is non-empty, is not the stub, and its `.done` sentinel exists.
- **Never infer delivery or progress from screen text.**
- **Before declaring a role dead, re-check its output file.** A launcher has reported failure for a
  role whose work had already landed.
- **Restart is one action followed by a fresh look, never a timer.**
- **A role must be able to verify where its instructions came from** — the task names an installed
  skill and points at a brief file; it never pastes a protocol.
- **Roles that share a CLI home cannot boot in the same instant.** The runner staggers them.

## What is not built yet

- **Per-role write scope.** An implementer is confined to its worktree by its prompt and its cwd,
  not by anything that would refuse a write outside them. A finder is read-only by instruction, not
  by enforcement. What actually constrains a role today is the working directory, the review, and
  the diff — which has held, but is a convention rather than a guarantee.
- **Cost-tiered routing.** `roles.json` pins one model per role. Nothing picks a cheaper model for a
  mechanical single-file task and an expensive one for a refactor; every task in a run costs the
  same regardless of how hard it is.
- **Reusing what the finder learned.** Findings are written per run and never read by the next one,
  so the same area gets mapped from scratch every time.
