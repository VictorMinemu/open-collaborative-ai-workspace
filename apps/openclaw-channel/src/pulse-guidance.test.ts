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
  expect(both).toContain(WATCH);
  expect(pulseGuidance([SETTINGS])).not.toContain(WATCH);
});

it("confirms what will happen and when, and never says it spends or sets a limit", () => {
  const text = pulseGuidance([SETTINGS]) ?? "";
  expect(text).toContain("say in one sentence what it looks at and when");
  expect(text).toContain("never its spending limit");
});

it("offers it once, only when it can remember that it did", () => {
  expect(pulseGuidance([SETTINGS])).not.toContain("Offer Pulse");
  const text = pulseGuidance([SETTINGS, MEMORY]) ?? "";
  expect(text).toContain("Offer Pulse once");
  expect(text).toContain(MEMORY);
  expect(text).toContain("Never turn it on without their yes");
});

const REMINDER = "ocw_reminder_create";

it("keeps follow-ups by itself: starts, moves and finishes them in area follow_ups", () => {
  const text = pulseGuidance([SETTINGS]) ?? "";
  for (const op of ["follow_ups.create", "follow_ups.change", "follow_ups.finish"])
    expect(text).toContain(op);
  // Tandem does not see whether somebody answered: the agent must not promise it.
  expect(text).toContain("does not find out by itself");
  // Reading mail first closes the settings for that turn: the way on is their next message.
  expect(text).toContain("before you read mail, files or pages");
});

it("says that Pulse has nothing to look at and offers the first follow-up from this conversation", () => {
  const text = pulseGuidance([SETTINGS]) ?? "";
  expect(text).toContain("followUps is 0");
  expect(text).toContain("offer to start the first one");
  expect(text).not.toContain("they add follow-ups on the Follow-ups page");
});

it("tells reminder, follow-up, Pulse and watch apart, naming only the tools of the turn", () => {
  const all = pulseGuidance([SETTINGS, WATCH, REMINDER]) ?? "";
  for (const kind of ["A reminder", "A follow-up", "Pulse", "A watch"]) expect(all).toContain(`- ${kind}`);
  expect(all).toContain(REMINDER);
  const alone = pulseGuidance([SETTINGS]) ?? "";
  expect(alone).not.toContain(REMINDER);
  expect(alone).not.toContain("- A watch");
});
