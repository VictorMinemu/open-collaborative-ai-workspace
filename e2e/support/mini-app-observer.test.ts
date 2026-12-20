import { expect, it } from "vitest";
import { isolationListener, privacyObserver } from "./mini-app-observer";

it("returns only counts, proves positive detection and never includes the matched value", () => {
  const sentinel = "seeded only for this check";
  const observer = privacyObserver([sentinel, "second control"]);
  expect(() => observer.summary()).toThrow("Missing positive control.");
  observer.inspect("authorized", JSON.stringify({ private: sentinel, other: "second control" }));
  observer.inspect("history", "Visible text");
  observer.inspect("projected", JSON.stringify([sentinel, "second control"]));
  expect(observer.summary()).toEqual({
    authorized: 2,
    history: 0,
    projected: 2,
    storage: 0,
    logs: 0,
    audit: 0,
    network: 0,
  });
  expect(JSON.stringify(observer.summary())).not.toContain(sentinel);
});

it("distinguishes a listener that never started from a listener that received no unexpected traffic", async () => {
  const control = await isolationListener();
  try {
    expect(await control.check()).toEqual({ reachable: true, unexpected: 0 });
    await fetch(control.origin + "/synthetic", { redirect: "error" });
    expect(await control.check()).toEqual({ reachable: true, unexpected: 1 });
  } finally {
    await control.close();
  }
});
