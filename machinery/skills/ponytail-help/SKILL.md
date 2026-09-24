---
name: ponytail-help
description: >
  Quick-reference card for Ponytail's six skills in the Arbiter skills-only
  installation. One-shot display. Use for "ponytail help", "what Ponytail
  skills are installed", or "how do I use Ponytail".
---

# Ponytail Help

Display this reference card when invoked. One-shot: do not change mode, write
flag files, or persist anything. This installation includes skills, not the
upstream Ponytail plugin or its automatic startup/subagent hooks.

## Levels

| Level | Base skill argument | What changes |
|-------|---------|-------------|
| **Lite** | `ponytail lite` | Build what's asked, name the lazier alternative in one line. |
| **Full** | `ponytail` | The ladder enforced: YAGNI → stdlib → native → one line → minimum. Default when invoked. |
| **Ultra** | `ponytail ultra` | YAGNI extremist. Deletion before addition. Challenges requirements before building. |

The base skill's level persists in that conversation until changed or stopped.

## Skills

| Skill | What it does |
|-------|--------------|
| **ponytail** | Lazy coding mode: simplest solution that works. |
| **ponytail-review** | Review a diff for over-engineering. |
| **ponytail-audit** | Audit a whole repository for over-engineering. |
| **ponytail-debt** | Collect `ponytail:` shortcut comments into a ledger. |
| **ponytail-gain** | Show the published benchmark scoreboard, not a per-repo measurement. |
| **ponytail-help** | This card. |

Select a skill by name in the Codex desktop picker. Codex CLI and IDE can use
`$ponytail-review` (or `/skills`); ask a Paseo agent for the named skill in chat.
The Arbiter/Orchestrator may use a named skill when the user explicitly asks.
The Paseo Ponytail toggle only auto-applies the base coding skill to Implementers.

## Deactivate

Say "stop ponytail" or "normal mode" to stop the base skill in the conversation.
The five other skills are one-shot reports or help; they do not set a mode.

## Configure Default Mode

The default intensity is `full` **when the base skill is invoked**. The
`PONYTAIL_DEFAULT_MODE` setting and plugin mode commands from upstream require
its lifecycle hooks; this skills-only installation does not install those
hooks. Use the Paseo workflow toggle or ask for a skill explicitly.

## Update

Update the Arbiter checkout and rerun its one-click setup to refresh these
pinned skill files. Upstream plugin marketplace auto-update is not installed.

## More

Full docs + examples: https://github.com/DietrichGebert/ponytail
