# Fast-mode fixture provenance

Captured from Paseo `0.5.1` on 2026-08-26 using the installed bundle. The feature payloads were
read through the bridge runtime with these commands (the temporary probe entry was removed after
capture):

```text
& $env:PASEO_CLI --version
node machinery/committee/tests/.live-feature-launch.mjs claude claude-opus-5 <temporary-output>
node machinery/committee/tests/.live-feature-launch.mjs claude claude-fable-5 <temporary-output>
node machinery/committee/tests/.live-feature-launch.mjs codex gpt-5.6-luna <temporary-output>
node machinery/committee/tests/.live-feature-launch.mjs copilot copilot <temporary-output>
```

`bridge-run-success.txt` was recaptured on 2026-08-26 from a real NON-FAST launch through the
bridge (`launchFastAgent` with `fast: false`, provider claude, model claude-opus-5), after the
bridge began carrying every launch: the result now includes `workspaceId` and `created`, because
the bridge emits no "Created workspace" preamble and reports the identity in the JSON instead.
The throwaway agent and its workspace were archived immediately after capture. The existing CLI
comparison fixture was captured with `paseo run --json` and the models negative fixture with:

```text
paseo provider models claude --json
```

The models listing is deliberately negative: it contains model metadata only and no
`list_provider_features` capability field or `fast_mode` entry.
