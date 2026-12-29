import type { ModelControl, RuntimeChoice, SessionControls, WorkSession } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { nextAgent, rowReason, switchChoice } from "./model-picker";

/** ADR-0158: the picker offers both agents of the session's device, and shows the one the next turn runs on. */

const model = (id: string, over: Partial<ModelControl> = {}) =>
  ({
    id,
    displayName: id.toUpperCase(),
    isDefault: false,
    legacy: false,
    available: true,
    reason: null,
    detail: null,
    ...over,
  }) as ModelControl;
const codex: RuntimeChoice = {
  runtime: "codex",
  available: true,
  message: null,
  models: [model("sol", { isDefault: true }), model("luna")],
};
const controls = { models: [model("opus"), model("sonnet")], switchTo: [codex] } as SessionControls;
const session = (pendingRuntime: WorkSession["pendingRuntime"]) =>
  ({
    runtime: "claude-code",
    pendingRuntime,
    settings: { requested: { model: "opus" }, effective: null, pending: false },
  }) as WorkSession;

describe("nextAgent", () => {
  it("is the session's own agent and model while no change waits", () => {
    for (const waiting of [null, undefined])
      expect(nextAgent(session(waiting), controls)).toMatchObject({
        runtime: "claude-code",
        model: { id: "opus" },
      });
  });

  it("is the waiting agent with the model picked for it, else that agent's default", () => {
    expect(nextAgent(session({ runtime: "codex", model: "luna" }), controls)).toMatchObject({
      runtime: "codex",
      model: { id: "luna" },
    });
    expect(nextAgent(session({ runtime: "codex", model: null }), controls).model?.id).toBe("sol");
    // The catalog is still loading: the agent is known, its model is not guessed.
    expect(nextAgent(session({ runtime: "codex", model: "luna" }), undefined)).toEqual({
      runtime: "codex",
      model: null,
    });
  });
});

describe("rowReason", () => {
  it("says why the whole agent cannot take over before why one model cannot", () => {
    const signedOut = { ...codex, available: false, message: "Codex is not signed in on Mac" };
    expect(rowReason(model("sol"), "codex", signedOut)).toBe("Codex is not signed in on Mac");
    expect(rowReason(model("sol"), "codex", { ...signedOut, message: null })).toBe(
      "Codex is not available here",
    );
    expect(rowReason(model("sol"), "codex", codex)).toBeNull();
    expect(rowReason(model("sol", { available: false, reason: "org_policy" }), "codex", codex)).toBe(
      "Not allowed by your organization",
    );
  });

  it("offers nothing from an API without the change", () => {
    expect(switchChoice({ models: [] } as unknown as SessionControls, "codex")).toBeUndefined();
  });
});
