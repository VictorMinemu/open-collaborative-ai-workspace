import { expect, it } from "vitest";
import { runGate } from "./run-gate.js";

it("blocks an orphaned Tandem run before model input, with no impact on other channels", () => {
  expect(runGate("agent:a:ocw:channel:conv", false)).toMatchObject({ outcome: "block" });
  expect(runGate("agent:a:ocw:channel:conv", true)).toBeUndefined();
  expect(runGate("agent:a:other:channel:conv", false)).toBeUndefined();
});
