import { describe, expect, it } from "vitest";
import { ApiRequestError } from "@/lib/api";
import { nextDefault } from "./accounts-section";
import { connectorStatus } from "./connector-page";
import { modeOptions, noteProblem } from "./connector-rules";

describe("a connector belongs to its viewer", () => {
  it("gives the viewer’s current audience precedence over saved connection or reconnect status", () => {
    const ready = { status: "ready", enabled: true } as const;
    expect(connectorStatus(false, ready, [])).toBe("Not available");
    expect(connectorStatus(false, ready, [{ status: "needs_reconnect" }])).toBe("Not available");
    expect(connectorStatus(true, ready, [{ status: "connected" }])).toBe("Working");
    expect(connectorStatus(true, ready, [{ status: "needs_reconnect" }])).toBe("Needs reconnecting");
    expect(connectorStatus(true, { ...ready, enabled: false }, [])).toBe("Turned off");
  });
  it("only offers choices stricter than the remaining policies", () => {
    expect(modeOptions("never").map((o) => o.value)).toEqual(["inherit", "when_tainted", "always"]);
    expect(modeOptions("when_tainted").map((o) => o.value)).toEqual(["inherit", "always"]);
    expect(modeOptions("always").map((o) => o.value)).toEqual(["inherit"]);
  });
  it("explains which remaining account is the oldest", () => {
    const accounts = [
      { id: "x", createdAt: "2026-10-04" },
      { id: "z", createdAt: "2026-10-01" },
      { id: "y", createdAt: "2026-10-02" },
    ];
    expect(nextDefault(accounts, "z")?.id).toBe("y");
    expect(accounts[0]?.id).toBe("x");
  });
  it("never repeats a secret or arbitrary error body", () => {
    const error = new ApiRequestError(422, "notes_secret", "sensitive");
    expect(noteProblem(error)).toBe("Notes can't contain passwords or keys. Remove it and save again.");
    expect(noteProblem(new Error("sensitive"))).not.toContain("sensitive");
  });
});
