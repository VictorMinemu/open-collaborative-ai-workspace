import { describe, expect, it } from "vitest";
import { settingsNotice } from "./slash";

const modelName = (id: string) => (id === "claude-opus-4" ? "Claude Opus 4" : id);

describe("settings command notices (07.22 D-11: the words the web shows)", () => {
  it("/effort names the setting as the Model picker does: How hard to think", () => {
    expect(settingsNotice({ effort: "high" }, true, modelName)).toBe(
      "How hard to think: High — applies to the next turn",
    );
    expect(settingsNotice({ effort: "high" }, false, modelName)).toBe("How hard to think: High (unchanged)");
    expect(settingsNotice({ effort: null }, true, modelName)).toBe(
      "How hard to think: Default — applies to the next turn",
    );
  });

  it("never says Reasoning", () => {
    for (const effort of ["low", "medium", "high", "xhigh", "max", null] as const) {
      expect(settingsNotice({ effort }, true, modelName)).not.toMatch(/reasoning/iu);
    }
  });

  it("keeps the other notices", () => {
    expect(settingsNotice({ model: "claude-opus-4" }, true, modelName)).toBe(
      "Model set to Claude Opus 4 — applies to the next turn",
    );
    expect(settingsNotice({ model: null }, true, modelName)).toBe(
      "Model set to Default — applies to the next turn",
    );
    expect(settingsNotice({ permissionMode: "default" }, true, modelName)).toBe(
      "Permission mode set to Ask first — applies to the next turn",
    );
    expect(settingsNotice({ fastMode: true }, false, modelName)).toBe("Fast mode on (unchanged)");
  });
});
