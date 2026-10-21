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
| **Lite** | `ponytail lite` | Build what was asked, name the smaller option in one line. |
| **Full** | `ponytail` | The smallest complete change, a check where the logic needs one, and a reply that names what was skipped and any risk. Default when invoked. |
| **Ultra** | `ponytail ultra` | Also questions the request and pushes back before building. |

The base skill's level persists in that conversation until changed or stopped.

## Skills

| Skill | What it does |
|-------|--------------|
| **ponytail** | Lazy mode itself: least new code, clear replies that name skipped work and risks. |
| **ponytail-review** | Quality review of a diff: bugs, security, load, missing tests, speed, what to cut. Each finding says what goes wrong and how to fix it. |
| **ponytail-audit** | The same quality review for the whole repo, ranked. |
| **ponytail-debt** | Harvest `shortcut:` comments into a tracked ledger. |
| **ponytail-gain** | Measured-impact scoreboard: less code, less cost, more speed. |
| **ponytail-help** | This card. |

In a Paseo chat, type `/` and pick the skill by name; this works for Codex
agents too, because the skills are installed in each Codex home. Codex CLI and
IDE can use `$ponytail-review` (or `/skills`). The Arbiter/Orchestrator may use a
named skill when the user explicitly asks. The Paseo Ponytail toggle only
auto-applies the base coding skill to Implementers.

## Deactivate

Say "stop ponytail" or "normal mode" to stop the base skill in the conversation.
The five other skills are one-shot reports or help; they do not set a mode.

## Configure Default Mode

The default intensity is `full` **when the base skill is invoked**. The
`PONYTAIL_DEFAULT_MODE` setting, the config file, and plugin mode commands from
upstream require its lifecycle hooks; this skills-only installation does not
install those hooks. Use the Paseo workflow toggle or ask for a skill explicitly.

## Update

Update the Arbiter checkout and rerun its one-click setup to refresh these
pinned skill files. Upstream plugin marketplace auto-update is not installed.
