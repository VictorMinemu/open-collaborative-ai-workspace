import { expect, it } from "vitest";
import { pulseGuidance } from "./pulse-guidance.js";

const SETTINGS = "ocw_settings";
const WATCH = "ocw_automation_propose";
const MEMORY = "ocw_memory_save";

it("is said only on a turn that can change Pulse", () => {
  expect(pulseGuidance([])).toBeNull();
  expect(pulseGuidance([WATCH, MEMORY])).toBeNull();
  expect(pulseGuidance([SETTINGS])).toContain("me.pulse");
});

it("tells Pulse from a watch, and names only the tools of the turn", () => {
  const both = pulseGuidance([SETTINGS, WATCH]) ?? "";
  expect(both).toContain("follow-ups");
  expect(both).toContain(`mail, orders or projects is a watch (${WATCH})`);
  expect(pulseGuidance([SETTINGS])).not.toContain(WATCH);
});

it("confirms what will happen and when, and never says it spends or sets a limit", () => {
  const text = pulseGuidance([SETTINGS]) ?? "";
  expect(text).toContain("say in one sentence what it looks at and when");
  expect(text).toContain("followUps is 0");
  expect(text).toContain("never its spending limit");
});

it("offers it once, only when it can remember that it did", () => {
  expect(pulseGuidance([SETTINGS])).not.toContain("Offer Pulse");
  const text = pulseGuidance([SETTINGS, MEMORY]) ?? "";
  expect(text).toContain("Offer Pulse once");
  expect(text).toContain(MEMORY);
  expect(text).toContain("Never turn it on without their yes");
});
