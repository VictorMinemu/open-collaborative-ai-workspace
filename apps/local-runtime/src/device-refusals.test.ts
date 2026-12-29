import { expect, it } from "vitest";
import { DeviceRefusals } from "./device-refusals.js";

const proof = { status: 401, step: "token" };

it("says so only after three refused proofs over at least 30 seconds", () => {
  const r = new DeviceRefusals();
  r.note(proof, 0);
  r.note(proof, 1_000);
  r.note(proof, 29_000);
  expect(r.refused).toBe(false);
  r.note(proof, 30_000);
  expect(r.refused).toBe(true);
});

it("needs three refusals however long they take", () => {
  const r = new DeviceRefusals();
  r.note(proof, 0);
  r.note(proof, 600_000);
  expect(r.refused).toBe(false);
});

it.each([
  ["an accepted proof", null],
  ["a refused challenge", { status: 401, step: "challenge" }],
  ["a server error", { status: 502, step: "token" }],
  ["a rate limit", { status: 429, step: "token" }],
  ["no network", new Error("fetch failed")],
])("starts again after %s", (_name, error) => {
  const r = new DeviceRefusals();
  for (const at of [0, 20_000, 40_000]) r.note(proof, at);
  expect(r.refused).toBe(true);
  if (error === null) r.clear();
  else r.note(error, 50_000);
  expect(r.refused).toBe(false);
  r.note(proof, 60_000);
  expect(r.refused).toBe(false);
});
