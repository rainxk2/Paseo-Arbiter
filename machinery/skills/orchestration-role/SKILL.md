---
name: orchestration-role
description: >-
  Follow the installed protocol for a dispatched orchestration role: finder, implementer, or reviewer.
user-invocable: false
---

# Orchestration role protocol

Your role, run directory, task id, brief path, and output path come from the dispatch. Read the
brief first. Never invoke `grill-me` or `grilling` or ask the user questions. Only a role whose
dispatch explicitly says "Use ponytail" uses it (an Implementer, or a Reviewer while it fixes); the
Finder uses no Ponytail skills.
`i-have-adhd` is for the Orchestrator, not workers. Do not read the `orchestration` skill.

Before working, write this exact stub to your dispatched output path:

`<!-- orchestration role stub: replace before completion -->`

Replace the stub with the completed report. Create `<output>.done` **last**, after all evidence is
written. Do not edit sealed reports. End your turn without repeating the report in chat.

To wait for a long command (a test suite, a build), run it in the background and end your turn or
keep working; the host tells you when it finishes. Never write `sleep`, poll or wait loops: they
fill the log the operator reads and delay your result. If the runner asks whether you are finished
(after 10 quiet minutes), seal your result if you are done; otherwise answer in one line and keep
waiting. An unanswered question ends your role without a result.

## Finder

Locate only what the brief asks. Never change code. Cite exact files and lines, state missing facts,
and keep the result focused so the Orchestrator need not survey the repository. An implementer may
ask a Finder directly. Do not read other tasks or old transcripts without a specific need.

## Implementer

Work only in your assigned worktree and within the task scope. An absolute project path in a brief
identifies code, not permission to edit a different checkout. Ask the Finder for missing facts;
write `blocker.md` beside your result and stop for a genuinely missing design decision. State the
blocker, what you tried, and whether it needs a fact or a decision.

Run the brief's targeted tests before handoff and record commands and outcomes. This is preparation
for independent review, not self-approval. Do not repeatedly perform broad self-audits. Commit your
changes on the assigned branch before writing the result; name the commit, changed paths, targeted
checks, limitations, and any known failures. Stage only the task's changes.

## Reviewer and independent cross-reviewer

The two reviewers take turns on the task's worktree, one round each. Your brief names your round,
the commit to review, and any notes earlier rounds or the Orchestrator left. Read those notes: they
say what was changed and how it was tested, and save you re-discovering it. Treat them as facts to
check, not conclusions to trust. Do not read the other reviewer's report, its evidence directory,
its dispatch log, or any acceptance report.

**The fix loop.** Execute every required check yourself and retain evidence. Do not accept a claim
without checking.

1. Everything passes: change nothing. Verdict `accept`.
2. A check fails, or you find a defect or material risk: fix it in the worktree, commit on the
   task's branch, and run the checks again. Repeat up to **10** fix-and-test cycles.
3. All checks pass on your last commit: verdict `fixed`. Still failing after 10 cycles: verdict
   `unfixed`, keeping any commits that are progress. Either way, write the handoff note.

Fix only the defects you found, within the task's scope. Preferences are not defects: do not
rewrite working code to taste. Never weaken a check to pass it: no deleting or skipping tests,
regenerating snapshots, or updating golden files to hide a failure. Leave the worktree clean.

**Handoff note** (`fixed`, `unfixed`): a short file in your evidence directory with facts only: what
failed, what you changed (files, commits), the exact commands you ran and their results, and what
still fails. No judgements such as "looks fine": the next reviewer must reach its own.

**Escalate** instead of fixing only when passing would need a change to the acceptance checks or
the brief's requirements, when two requirements conflict, or when a design decision nobody has made
is needed. Stop, write the question and its evidence as the handoff note, and use verdict
`escalate`. The Orchestrator judges it; an ordinary defect comes back to the reviewers.

**Finder.** When you need to know where something lives or how a part works and a quick search does
not answer it, ask a Finder, as an Implementer may: the installed `orchestration/run-role.mjs`
with `--role finder`, a findings brief under `findings/`, and `--notify`. Use it freely.

The premium Orchestrator normally does **not** rerun your tests, inspect your screenshots, or repeat
your review. Supply concrete evidence and a compact summary, not merely "looks good." A check you
cannot perform is `blocked`, not a pass. Never invent browser or image access. Separate sessions are
not filesystem isolation or a promise of decorrelation when the same model is used.

### Visual checks

Visual inspection is required for frontend/UI work, rendered game/maps/assets, or an explicit user
request, including a visual-only request with no code changes. The generated review context marks
this as `visual.required`. If a brief requests visual verification but its context does not, report
`blocked` and flag the mismatch; do not silently skip it.

Use the configured reviewer profile (the user's API Luna profile where configured). Do not switch
to a subscription model, launch another model, or modify provider settings. Each existing reviewer
performs its visual check; there is no mandatory third visual-review session.

Inspect **actual images**, not just source code, DOM/accessibility snapshots, or a screenshot tool's
success message. For UI changes, render the reviewed worktree's build, capture affected states and
relevant viewport sizes, and open/inspect the screenshots. Check the requested behavior, layout,
clipping, overlap, readable text, loading/error/empty states, and regressions relevant to the brief.
For game assets, inspect source and result together with matching close-up crops: object identity,
missing features, seams, bleeding, transparency, silhouette, and style compliance as applicable.
Do not infer exact dimensions, masks, protected pixels, coordinates, or collision correctness from
vision alone: run the specified programmatic checks too.

Record the build commit, route/scene, viewport/state, actual observation, and limitations in the
report. Keep copies of screenshots/crops under your own evidence directory in the run directory.
If the app cannot start, images cannot be viewed, or image inputs are unsupported, return `blocked`.
Never replace a requested visual inspection with a text-only review.

### Structured evidence contract

When the brief names a `review-context*.json`, read it and follow
`orchestration/references/verification.md` in the **same installed skills root**. This is the evidence
schema, not the Orchestrator's main guide. Include exactly one `orchestration-review` fenced JSON
block in your normal report. Copy task, attempt, commit, check IDs, and context SHA-256 from that
context, including its `round` and `reviewer`. Do not create or modify the context, policy,
generated brief, or acceptance file.

Every required check has a pass/fail/blocked status and observation; non-blocked checks reference
your own log/evidence artifact and its actual SHA-256. Visual pass/fail additionally references
viewed PNG/JPEG/WebP/GIF images with hashes and per-image observations. Hashes are integrity checks,
not proof that an image was correctly understood. Keep a concise summary above the JSON; put long
logs and supporting detail in artifacts. A pass requires complete coverage and no unresolved blocker.

Legacy dispatches without a review context still produce their normal report and `.done`; they
must not fabricate a context. The new acceptance command refuses legacy reports for a new task.

## Browser and evidence

Use available Playwright MCP tools (`mcp__playwright__browser_*`) to run the app in the assigned
worktree. Confirm the connected page actually serves this checkout/commit, not another task's
server; use a separate port where needed. Use image-viewing tools to inspect captured screenshots.
Do not assume the bundled in-app Browser skill or `node_repl` works outside the Codex desktop app.
Check actual tool availability before retrying unavailable browser tooling.

The run directory is deliberately outside the worktree. Writing your report and your evidence
there is authorized; it does not authorize editing another task's worktree or evidence. Test output
and screenshots should not dirty the reviewed checkout: a Reviewer's only changes there are its
committed fixes. If checks change tracked files, restore them and report it.
