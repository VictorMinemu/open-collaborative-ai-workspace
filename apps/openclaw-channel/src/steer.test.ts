import { expect, it } from "vitest";
import { STEER_SUPPORTED, steerIntoRun } from "./steer.js";
import { createFakeRuntime } from "./testing/fake-runtime.js";

it("keeps the advertised capability aligned with the real-cell verdict", () => {
  expect(STEER_SUPPORTED).toBe(true);
});

const joined = { dispatchResult: { deferredToActiveRun: "steer" } };
const params = {
  eventId: "e",
  activeEventId: () => "e",
  cfg: {},
  accountId: "a",
  agentId: "bot",
  sessionKey: "ocw:key",
  ctxPayload: {},
  tools: ["ocw_ask"],
  signal: new AbortController().signal,
};
it.each([
  [joined, false, "steered"],
  [{ dispatchResult: { deferredToActiveRun: "followup" } }, false, "declined"],
  [{}, false, "declined"],
  [joined, true, "declined"],
] as const)("admits only a confirmed join (%o, started=%s)", async (result, start, expected) => {
  const { runtime, dispatches } = createFakeRuntime({ dispatchResults: [result], fireAgentRunStart: start });
  expect(await steerIntoRun({ ...params, runtime })).toBe(expected);
  expect(dispatches).toHaveLength(1);
  expect(dispatches[0]).toMatchObject({
    toolsAllow: ["ocw_ask"],
    replyOptions: {
      queueModeOverride: "steer",
      disableTools: false,
      abortSignal: { aborted: expected === "declined" },
    },
  });
  expect(dispatches[0]?.replyOptions).not.toHaveProperty("thinkingLevelOverride");
});
it("rejects a different active turn without dispatch and never enables a tool on a tool-less turn", async () => {
  const { runtime, dispatches } = createFakeRuntime();
  expect(await steerIntoRun({ ...params, runtime, activeEventId: () => "other" })).toBe("declined");
  expect(dispatches).toHaveLength(0);
  await steerIntoRun({ ...params, runtime, tools: [] });
  expect(dispatches[0]).toMatchObject({ toolsAllow: [], replyOptions: { disableTools: true } });
});
