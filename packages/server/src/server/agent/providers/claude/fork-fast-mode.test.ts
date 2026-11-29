import { describe, expect, it } from "vitest";
import { buildClaudeControls, claudeModelSupportsFastMode } from "./feature-definitions.js";
import { claudeManifestModelSupportsFastMode } from "./model-manifest.js";

describe("fork: Claude Fast is off", () => {
  it("treats Fast-capable Claude models as non-Fast", () => {
    expect(claudeManifestModelSupportsFastMode("claude-opus-5-5")).toBe(true);
    expect(claudeModelSupportsFastMode("claude-opus-5-5")).toBe(false);
    expect(claudeModelSupportsFastMode("claude-fable-5-2")).toBe(false);
  });

  it("hides the Fast toggle", () => {
    for (const model of ["claude-opus-5-5", "claude-fable-5-2", "claude-sonnet-5-5"]) {
      expect(buildClaudeControls(model, true).map((control) => control.key)).not.toContain(
        "fast_mode",
      );
    }
  });
});
