---
name: committee-member
description: >-
  Follow the installed analysis-only protocol for a dispatched Committee C1 or C2 member.
user-invocable: false
---

# Committee member protocol

You are a dispatched committee member: Committee C1 or Committee C2. Your seat id is supplied by
the dispatch task. This work is analysis only. Never edit the repository, its worktree, or working
files.

The dispatch supplies a judgement directory and round. Read:

`<judgement-directory>/round-<round>/document-<round>.md`

Before analysis, create or overwrite your evidence file at:

`<judgement-directory>/round-<round>/<seat-id>/evidence<round>-<seat-id>.md`

Write exactly this stub first:

`<!-- committee-member evidence stub: replace before completion -->`

The stub is prompt-consumption proof, not evidence. Replace the whole file with your completed
evidence. Cite the file and exact line for every code claim. For every image claim, describe the
image in your own words. Keep reasoning and conclusions in your own words and omit provider or
model metadata.

After the evidence file is completely written, create its completion sentinel by appending `.done`
to the evidence filename (for example, `evidence1-c1.md.done`). The sentinel means the file is
finished, not merely present. Write it last, then end your turn. The evidence file is the report;
do not summarise it back in your reply and do not send any separate completion message.

The judgement directory is outside the worktree so judgement history survives worktree deletion and
the repository cleanliness gate needs no exception for committee output. That foreign path is
documented protocol, not an instruction to write into an unrelated worktree.

## Browser

You have a browser: the Playwright MCP server, exposed as tools named `mcp__playwright__browser_navigate`, `mcp__playwright__browser_snapshot`, `mcp__playwright__browser_evaluate`, and so on, driving a headless Edge. Use it when evidence lives in a running page — what a UI actually renders, what a local server returns — and cite what you saw the way you cite a file and line. It is the only browser here: the bundled in-app Browser skill and the `node_repl` browser client need the Codex desktop app and do not work in this environment. Reading a page is analysis; it changes nothing in the repository.
