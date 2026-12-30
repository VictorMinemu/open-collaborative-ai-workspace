import { expect, it } from "vitest";
import { type RuntimeProblemInputs, runtimeProblem } from "./runtime-problem";

const at = (over: Partial<RuntimeProblemInputs>) =>
  runtimeProblem({
    daemon: "starting",
    failures: 0,
    lastExit: null,
    waitedMs: 0,
    toolsKnown: false,
    ...over,
  });

it("says nothing while a start or the tool check is still in time", () => {
  expect(at({ waitedMs: 19_999 })).toBeNull();
  expect(at({ daemon: "unavailable", waitedMs: 19_999 })).toBeNull();
  expect(at({ daemon: "restarting", failures: 1, lastExit: 1 })).toBeNull();
  expect(at({ daemon: "running", waitedMs: 59_999 })).toBeNull();
  expect(at({ daemon: "running", waitedMs: 600_000, toolsKnown: true })).toBeNull();
});

it("never waits forever: every state that can last has a reason", () => {
  expect(at({ waitedMs: 20_000 })).toBe("The runtime is taking too long to start.");
  expect(at({ daemon: "unavailable", waitedMs: 20_000 })).toBe("The runtime does not answer.");
  expect(at({ daemon: "running", waitedMs: 60_000 })).toBe(
    "Tandem could not check the coding tools on this computer.",
  );
  expect(at({ daemon: "external" })).toContain("Another Tandem runtime");
});

it("names a refused start soon, with its fixed code (ADR-0199)", () => {
  expect(at({ daemon: "unavailable", refusal: "endpoint_unverified", refusedMs: 4_999 })).toBeNull();
  // Each new attempt looks like a start for a moment: the sentence and its button stay.
  for (const daemon of ["unavailable", "starting"] as const)
    expect(at({ daemon, refusal: "endpoint_unverified", refusedMs: 5_000 })).toBe(
      "The runtime could not start (endpoint_unverified). Tandem keeps trying by itself. You can also retry now.",
    );
  expect(at({ daemon: "running", refusal: "endpoint_unverified", refusedMs: 9_000 })).toBeNull();
});

it("keeps the reason through the short starts between failures", () => {
  for (const daemon of ["starting", "restarting"] as const) {
    expect(at({ daemon, failures: 2, lastExit: 1 })).toContain("closes right after it starts (code 1)");
    expect(at({ daemon, failures: 5, lastExit: "blocked" })).toContain("security software");
    expect(at({ daemon, failures: 2 })).toContain("closes right after it starts.");
  }
});

it("leaves a paused, stopped or locked runtime to its own label", () => {
  for (const daemon of ["stopped", "locked"] as const) expect(at({ daemon, waitedMs: 600_000 })).toBeNull();
});
