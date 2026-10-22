---
name: orchestration
description: >-
  Implement a decided plan with API workers, accept complete independent-review evidence,
  require visual checks for frontend work or explicit requests, and escalate real design decisions.
user-invocable: true
---

# Orchestration

Run `/orchestration <verdict-file or task>`. The committee settles decisions; the Orchestrator
turns the decided work into bounded, independently reviewed changes. This also works directly,
without an Arbiter loop. Do not open a committee merely to run implementation or verification.

The conversation that types `/orchestration` is the Orchestrator; stay in it. Every worker below is
launched by `RUNNER` or `review-task.mjs` as its own Paseo agent. Never use the host's built-in
sub-agent tools (Codex `spawn_agent`, Claude's Task/Agent tool) for any part of this workflow, and
never start `loop-run.mjs` from here.

Ponytail is for Implementers only. If this conversation has Ponytail mode active (for example a
Claude Code session hook announced "PONYTAIL MODE ACTIVE"), it does not apply to you as
Orchestrator: ignore its rules for this workflow. It reaches Implementers through the
`workflowSkills.orchestration.ponytail` switch, never through this conversation.

## Keep the premium lead out of routine verification

The Orchestrator owns task boundaries, dependencies, acceptance criteria, important exceptions,
merges, and the final outcome. API workers inspect code, run tests, reproduce failures, and inspect
images. The Orchestrator checks **whether the evidence covers the request**, not the work again.

Do not routinely rerun tests, reopen diffs, inspect screenshots, browse the application, or re-read
full worker transcripts after reviews. Do not personally act as a third reviewer. Open narrow
supporting evidence only for a material ambiguity that a focused API follow-up cannot resolve.
Missing evidence normally goes back to an API worker, not to the subscription lead to recreate.

Do not change the operator's models, credentials, or billing profiles. The existing Finder,
Implementer, Reviewer, and independent Cross-review settings stay in `roles.json`. Visual checks
use those same reviewer profiles (Luna where configured), not a new subscription-backed model.
The Arbiter and its decision process are unchanged.

## Roles

| Role | Responsibility |
| --- | --- |
| Orchestrator | Read the request/verdict, define tasks and acceptance, read compact results, resolve exceptions, merge. Never edit product code. |
| Finder | Answer scoped repository questions read-only; cite files and lines. Findings can go directly to an implementer. |
| Implementer | Make one coherent change in its own worktree, run targeted checks, commit, and report. |
| Two API reviewers | Independently inspect the same diff, execute required checks, and supply verifiable evidence. Include visual inspection when required. |
| `review-task.mjs` | Launch both existing reviewer slots, validate sealed evidence and commit identity, return one compact result. No LLM, implementation, or merge. |

Workers are fresh per task/review. The lead never surveys the repository to discover where code
lives: ask the Finder and use its findings. Read short summaries first, evidence on demand. Keep
logs, screenshots, full reports, and historical incident details outside the lead's normal context.

## Optional lead skills

For direct invocation, read `workflowSkills.orchestration` in `COMMITTEE_HOME/loop.json` or
`~/.committee/loop.json`. Absent switches mean off. For driver launches, follow the effective skills
in its prompt. Never use `grill-me`/`grilling` or ask implementation/review questions of the user.
Record reasonable assumptions. `iHaveAdhd` enables `i-have-adhd` only for lead-facing output.
`ponytail` enables `--ponytail` on Implementer launches only; never enable it for Finder/Reviewers.
Do not auto-use it as the lead; honor an explicit named `ponytail-*` request within the no-code role.

## Before dispatch

Create a new run directory outside the checkout; number it max-plus-one and never reuse a number.
Read `source-verdict.md` and/or `source-plan.md` when supplied. A source plan with no verdict is a
valid start: record downstream choices in `decisions.md` rather than opening a committee by default.

Split independent work into tasks; overlapping changes must be sequenced. One task is one branch
and one worktree, named by the existing runner as `rNNN-tNNN`. Write `tasks/tNNN/brief.md` with a
short Title Case heading, goal, known relevant paths, constraints, and a concrete definition of done.
Carry context, not micromanaged implementation instructions. Unknown paths call for a Finder query.

Permit and require targeted implementer self-tests before handoff. They are not independent
approval. Do not request repeated broad self-audits. Require a committed, clean worktree before review.

Write `tasks/tNNN/verification.json` **before implementation**. It is the acceptance contract:

```json
{
  "schemaVersion": 1,
  "baseCommit": "FULL_BASE_COMMIT_SHA_BEFORE_THIS_TASK",
  "frontend": true,
  "visualRequested": false,
  "checks": [
    { "id": "targeted-tests", "description": "Run the relevant test command and record its exit status and output." },
    { "id": "requested-behavior", "description": "Verify the specific requested behavior and relevant non-regression constraints." }
  ]
}
```

Use the real full Git base SHA, not a branch name or the placeholder above. Replace the example
checks with task-specific, checkable requirements. List exact structural/mask/coordinate checks for
image pipelines when applicable; vision is not a replacement for deterministic checks.

**Set `frontend: true` for frontend/UI or rendered game/map/asset work. Set `visualRequested: true`
whenever the user explicitly asks for visual inspection, even for backend or visual-only work.**
Carry these requirements into reworks and integration checks. The helper additionally detects
common frontend/image paths in the actual diff; this is a safety net, not a complete classifier.
A false frontend declaration or an unusual file extension must not erase user intent.

## Execute and review

`RUNNER` is the installed `orchestration/run-role.mjs`; `CHECKER` is the adjacent `review-task.mjs`.
Use the same installed skills root, normally `~/.claude/skills` or `~/.codex/skills`.
Do not call provider CLIs or import model SDKs directly.

```text
node RUNNER --dir RUNDIR --run 1 --role finder --task f001 --brief findings/f001.brief.md --notify
node RUNNER --dir RUNDIR --run 1 --role implementer --task t001 --brief tasks/t001/brief.md --repo MAIN_REPO --worktree --notify
node CHECKER --dir RUNDIR --run 1 --task t001 --brief tasks/t001/brief.md --notify
```

**Waiting.** Start each `RUNNER` and `CHECKER` command in the background with `--notify`, then end
your turn (or start other independent work). When the role or the reviews end, the script sends
you a Paseo message such as `[runner] implementer for t001 (attempt 1) finished: complete. Output:
...`; that message starts your next turn. **Never write sleep, poll or wait loops** (`while`, `sleep
30`, repeated `--status` checks): they flood the run log the operator reads afterwards, and while
one runs you cannot answer the operator's messages. If no message arrives and you need the state,
run `node RUNNER --status` once. A worker's own permission requests are answered by the runner:
an Implementer's request is approved unless it would damage the machine, and a destructive one
ends the role as `blocked_on_permission` for the operator.

The checker reads the recorded `.worktree`, verifies a clean commit, binds the policy and brief to
that commit, and invokes review-1 followed by the `--independent` review-2. It does not skip the
second review merely because the first rejected the change. It reuses sealed current-attempt
reports on resume; it never treats an unsealed report as complete. No premium lead turn is needed
between the two review launches.

The operator can switch the cross-review off (`reviewer.independentEnabled: false` in `roles.json`,
the Cross-review card in the Committee plugin). The checker then launches review-1 only and
accepts on it alone; its result says `"crossReview": false`. That is the operator's choice, not a
gap: wherever this skill says "both reviews", read "the configured reviews". Never switch it
yourself, and never skip review-2 while it is on.

Both reviewers perform applicable visual checks inside their existing API sessions. They must
inspect actual screenshots/images of the reviewed output, record observations and limitations,
and retain evidence. DOM text alone is not visual inspection. Unavailable image tools, an app that
cannot start, or missing screenshots means **blocked**, not visually approved.

Read the checker's compact JSON and `acceptance[-aN].json` summary, not every report by default:

- `accepted`: both reviewers accepted, all required checks and visual checks passed, and artifacts
  match the reviewed task/attempt/commit. Check coverage against the original request, then proceed.
- `rework`: a valid review rejects the change. Use the localized diagnosis to write the repair brief.
- `blocked`: evidence is missing, invalid, stale, incomplete, or a check cannot run. Route a focused
  API investigation or resolve the machinery problem. Never waive a required check to obtain a pass.

A file hash proves integrity, not semantic correctness or visual understanding. Two sessions using
the same model may share blind spots. Preserve independent review and use stronger judgement only
when concrete ambiguity warrants it; do not silently change the billing arrangement.

## Rework and exceptions

Write a repair brief from the reviewer's diagnosis and evidence. Do not personally reproduce every
failure or re-derive the code change. A claimed defect that cannot be reproduced gets a focused API
investigation; the Orchestrator does not unilaterally override a rejection. A preference is not a
blocking defect. Contradictory requirements need a decision, not endless testing.

A fresh rework implementer uses the **same recorded worktree and branch**. Never pass `--worktree`
on rework. Increment the attempt so all earlier reports remain intact:

```text
node RUNNER --dir RUNDIR --run 1 --role implementer --task t001 --brief tasks/t001/rework-1.md --repo RECORDED_WORKTREE --attempt 2
node CHECKER --dir RUNDIR --run 1 --task t001 --brief tasks/t001/rework-1.md --attempt 2
```

Both reviews must pass on the new commit. Three attempts at the same defect is the brake: original
implementation plus two reworks, never a blind fourth. This release automates the two-review stage,
not the entire implement/fix loop; the Orchestrator still prepares bounded rework briefs.

Escalate only a question that changes what to build: an unsettled design choice, conflicting
requirements, or a contradicted premise. Missing facts go to Finder. Ordinary defects go to rework.
Library choice, naming, file placement, and other downstream choices are normally recorded in
`decisions.md` without escalation. Read `asked-questions.md` before escalating; never submit the same
question twice in one chain. Write the single question and existing evidence to `escalation-NNN.md`.

## Acceptance, integration, merge, and cleanup

Immediately before merging, run the same checker with `--check-only`. This launches **no agents**
and revalidates the current commit, clean worktree, sealed reports, policy, and artifacts. Require
exit code zero and `status: accepted`. Never rely on an old acceptance file alone. Merge only the
reviewed commit/branch. Any implementation or conflict-resolution change needs a new attempt and
both reviews; no approval carries across an unreviewed commit.

The lead may perform Git merge/abort operations, but never edit code. Abort a failed merge first;
use a Finder/API worker for conflict diagnosis, then a fresh implementer for the resolution and
both reviews again. Do not repair conflicts in the lead conversation.

When multiple tasks interact, assign API workers the required checks against the combined
integration checkout before declaring the run shipped. Include visual inspection of the combined
frontend when applicable. Separate task approvals alone do not establish integration correctness.

After a successful merge, record cleanup through the existing runner:

```text
node RUNNER --dir RUNDIR --run 1 --cleanup-task --task t001 --repo MAIN_REPO
```

Default cleanup keeps the branch, worktree, and workspace. Do not add `--archive` without an explicit
operator request. Do not edit `.workspace.json`. Preserve unresolved worktrees as evidence.
For cleanup failures, lifecycle details, and terminal-file formats, read
[operations.md](references/operations.md) **only when needed**. Do not load it as startup context.

Write exactly one `outcome.md`. Its first line after the title is bare `status: shipped`,
`status: escalated`, `status: failed-procedural`, or `status: stopped`. Shipped means reviewed,
accepted, integrated, and merged, not merely implemented. Name the commits and acceptance artifacts.
Always include the `Leftovers` JSON block; use `{"tasks":[]}` when empty. Record cleanup refusals
without turning an otherwise shipped run into a failed-procedural result. Reserve stopped for an
operator stop; evidence or machinery failures are not permission to claim shipment.
