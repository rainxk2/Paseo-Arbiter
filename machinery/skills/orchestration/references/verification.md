# Verification evidence contract (version 1)

Read this only when dispatched to review with a `review-context[-aN].json`. The helper uses the
existing `roles.json` reviewer and independent-reviewer profiles unchanged. In the operator's Luna
setup these are API sessions; the helper adds no model selection or paid visual-review slot.

## Worker output

Keep the existing report filename (`review-1.md`, `review-2.md`, or attempt-suffixed variants).
Write a compact summary, concrete defects/risks/preferences, and evidence links. Include exactly
one fenced block tagged `orchestration-review`, containing valid JSON in this shape:

```orchestration-review
{
  "schemaVersion": 1,
  "task": "t001",
  "attempt": 1,
  "commit": "COPY_FULL_COMMIT_FROM_CONTEXT",
  "contextSha256": "COPY_CONTEXT_SHA256_FROM_CONTEXT",
  "reviewer": "review-1",
  "verdict": "accept",
  "summary": "All required checks passed; no blocking findings.",
  "checks": [
    {
      "id": "COPY_CHECK_ID_FROM_CONTEXT",
      "status": "pass",
      "observation": "Actual command, exit status, and observed result.",
      "evidence": {
        "path": "tasks/t001/evidence-review-1-a1/targeted-test.log",
        "sha256": "ACTUAL_ARTIFACT_SHA256"
      }
    }
  ],
  "visual": {
    "status": "pass",
    "observation": "Actual build commit, route or scene, viewport/state, coverage and limitations.",
    "images": [
      {
        "path": "tasks/t001/evidence-review-1-a1/render.png",
        "sha256": "ACTUAL_IMAGE_SHA256",
        "observation": "Specific observed features and defects in this image."
      }
    ]
  }
}
```

All placeholders must be replaced with actual values. Copy every check ID from the context exactly
once. `reviewer` identifies the dispatched slot, not the provider/model: infer it from your output
filename. Never read the other review or its evidence. Write artifacts under your own unique
reviewer/attempt directory, relative to the run root. Paths escaping the run (including symlinks)
are refused. Do not store secrets or unrelated personal information in evidence.

`verdict`: `accept`, `reject`, or `blocked`. Each check status: `pass`, `fail`, or `blocked`.
Non-blocked checks need a nonempty evidence file and its actual SHA-256, not just a command you
intend to run. Include commands, outputs, environment, and outcomes in those artifacts. A blocked
check still needs an observation explaining what is missing.

Visual status: `pass`, `fail`, `blocked`, or `not-required`. Visual pass/fail needs at least one
actual PNG/JPEG/WebP/GIF artifact and per-image observations. `not-required` is allowed only when
the context does not require visual inspection. Use `{"status":"not-required","images":[]}`.
Unavailable browser/image capability must produce a blocked verdict, not a visual pass or waiver.
An image inspection that discovers a real defect produces a reject verdict and visual fail.

Accept only if every check passed and required visual inspection passed. Reject for demonstrated
defects/material risks. Block for missing access, incomplete evidence, or an unresolved requirement.
A blocked required check or visual inspection takes precedence over a `reject` verdict in the
final result: return `blocked`, not implementation `rework`, even when another review found a defect.
Do not spend an implementation attempt fixing unavailable browser, image, or test access.
Keep the summary under 2,000 characters; the lead sees a bounded excerpt and artifact paths.

## Visual evidence quality

Render the actual reviewed worktree, not a stale dev server or a different task's checkout.
Inspect full views and relevant detail crops. For transformation work, compare the original and
result side by side and include the referenced source/result artifacts. Record what was actually
inspected and what could not be verified. A screenshot file being created is not proof it was viewed.
DOM/accessibility snapshots can support behavior checks but never replace image inspection.
Use programmatic checks for exact dimensions, protected pixels, masks, coordinates and topology.

The helper checks completion, schema, coverage, commit/context identity, artifact existence, hashes,
and image signatures. It cannot prove a model correctly perceived an image or independently
reasoned about a defect; that remains the API reviewer's responsibility. Separate sessions do not
enforce filesystem isolation or eliminate correlated errors when both use Luna.

## Sealing and retries

Write artifacts first, then the completed Markdown report, then `<report>.done` last. Do not edit
any sealed report or another review's artifacts. The context and generated review brief are immutable
within an attempt. Changed code, requirements, or policy require a new attempt and fresh reviews.

The helper owns `review-seals[-aN].json`, bound to the attempt and review context. It records each
sealed report's SHA-256 when first observed, before validation or the next reviewer dispatch, and
never replaces that hash on later evaluations. This includes rejected or invalid sealed reports.
Do not create, edit, or delete this ledger. Both normal resume and `--check-only` compare current
reports with these original hashes, independently of the replaceable acceptance summary.
`--check-only` cannot establish a missing hash. Missing, malformed, or mismatched ledgers block
verification; legacy attempts without a ledger require a new attempt rather than rebaselining old
reports. The ledger is a protocol integrity record, not protection against an actor able to rewrite
both reports and the ledger on the filesystem.

The code writes `acceptance[-aN].json` and prints a compact result. Exit zero means `accepted`;
nonzero means `blocked` or `rework`. Full reports and evidence remain available on disk. The
Orchestrator must rerun `--check-only` immediately before merging; a previous acceptance file is
not a durable permission to merge arbitrary later changes.

This is an evidence gate used by the orchestration protocol, not an OS sandbox, a GitHub branch
protection rule, or a merge service. Existing raw `run-role` dispatches remain available; bypassing
the helper does not satisfy the new orchestration acceptance policy.
