import { expect, it } from "vitest";
import { createFakeRuntime } from "./fake-runtime.ts";

it("records dispatches and reports the active-run verdict verbatim", async () => {
  const result = { dispatchResult: { deferredToActiveRun: "steer" } };
  const { runtime, dispatches } = createFakeRuntime({ dispatchResults: [result] });
  const dispatch = { replyOptions: { queueModeOverride: "steer" } };
  expect(await runtime.channel.inbound.dispatch(dispatch)).toEqual(result);
  expect(dispatches).toEqual([dispatch]);
});
