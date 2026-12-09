import { PERMISSION_MODE_LABELS, PERMISSION_MODE_ORDER } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { MODE_ITEMS, SHARE_DIALOG_DESCRIPTION } from "./device-sharing";

/** Device sharing (07.22-11, D-11): the caps an owner picks use the same plain mode words as the composer. */
describe("device sharing mode words", () => {
  it("lists the caps in the contracts order with the plain names", () => {
    expect(MODE_ITEMS).toEqual(
      PERMISSION_MODE_ORDER.map((value) => ({ value, label: PERMISSION_MODE_LABELS[value] })),
    );
    expect(MODE_ITEMS.map((m) => m.label)).toEqual([
      "Ask first",
      "Edit without asking",
      "Automatic",
      "Full access",
      "Plan only",
    ]);
  });

  it("says a new grant starts on Ask first", () => {
    expect(SHARE_DIALOG_DESCRIPTION).toBe(
      "They start on Ask first. Raise their maximum mode from the list afterwards.",
    );
    expect(SHARE_DIALOG_DESCRIPTION).toContain(`They start on ${PERMISSION_MODE_LABELS.default}.`);
  });
});
