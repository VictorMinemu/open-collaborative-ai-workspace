import { describe, expect, it } from "vitest";
import { START_PATIENCE_MS } from "../shared/runtime-problem";
import { type UpdateDaemonInputs, updateDaemonKind } from "./update-daemon-kind";

const base: UpdateDaemonInputs = {
  state: "running",
  external: false,
  changing: false,
  paused: false,
  storageReady: true,
  waitingToRestart: false,
  waitedMs: 0,
};
const kind = (over: Partial<UpdateDaemonInputs>) => updateDaemonKind({ ...base, ...over });

describe("what an app update finds on this computer", () => {
  it("installs around the app's own runtime, held or known not to run", () => {
    expect(kind({})).toBe("ours");
    expect(kind({ state: "stopped" })).toBe("stopped");
    expect(kind({ state: "stopped", paused: true })).toBe("paused");
    expect(kind({ state: "restarting", waitingToRestart: true })).toBe("stopped");
  });

  it("names a runtime started by hand only when there is one", () => {
    expect(kind({ state: "external", external: true })).toBe("external_install");
    expect(kind({ state: "external", external: true, changing: true })).toBe("external_install");
    for (const state of ["starting", "restarting", "locked", "unavailable"] as const)
      expect(kind({ state })).not.toBe("external_install");
    expect(kind({ storageReady: false })).not.toBe("external_install");
    expect(kind({ changing: true })).not.toBe("external_install");
  });

  it("asks to wait only while waiting helps", () => {
    expect(kind({ changing: true })).toBe("changing");
    expect(kind({ state: "starting", waitedMs: START_PATIENCE_MS - 1 })).toBe("changing");
    expect(kind({ state: "starting", waitedMs: START_PATIENCE_MS })).toBe("unanswered");
  });

  it("never takes a runtime it cannot account for as stopped", () => {
    expect(kind({ state: "unavailable" })).toBe("unanswered");
    expect(kind({ state: "locked" })).toBe("unanswered");
    // A survivor of another version, still at work.
    expect(kind({ state: "restarting" })).toBe("unanswered");
    for (const state of ["running", "stopped", "restarting"] as const)
      expect(kind({ state, waitingToRestart: true, storageReady: false })).toBe("unanswered");
  });
});
