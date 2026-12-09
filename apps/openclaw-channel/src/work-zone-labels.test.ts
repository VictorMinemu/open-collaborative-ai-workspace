import { describe, expect, it } from "vitest";
import { WORK_ZONE_MODE_LABELS } from "./work-zone-labels.js";

describe("Work Zone mode words (07.22 D-11): the bot reads the words people read", () => {
  it("mirrors PERMISSION_MODE_LABELS in packages/contracts session-settings.ts exactly", async () => {
    const contracts = (await import(
      new URL("../../../packages/contracts/src/session-settings.ts", import.meta.url).href
    )) as { PERMISSION_MODE_LABELS: Readonly<Record<string, string>> };
    expect({ ...WORK_ZONE_MODE_LABELS }).toEqual({ ...contracts.PERMISSION_MODE_LABELS });
  });

  it("never says the retired developer words", () => {
    const words = Object.values(WORK_ZONE_MODE_LABELS);
    expect(words).not.toContain("Supervised");
    expect(words).not.toContain("Accept edits");
    expect(words).not.toContain("Auto");
    expect(words).not.toContain("Plan");
  });
});
