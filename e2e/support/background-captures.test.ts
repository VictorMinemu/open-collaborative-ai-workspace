import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { BACKGROUND_SCREENS } from "./background-work";

it("each R8 screen has one capture in its assigned journey", () => {
  const groups = {
    recovery: ["recovery-action", "recovery-redacted"],
    pulse: ["pulse-off", "pulse-review", "pulse-limit", "pulse-enabled"],
    routines: ["routines-interview", "routine-review", "routine-saved"],
    "follow-ups": ["follow-edit", "follow-active", "follow-evidence", "follow-paused"],
    missions: ["mission-draft", "mission-progress", "mission-partial", "mission-complete"],
    helpers: ["helpers-parallel", "helper-approval", "helper-result", "helpers-stopped"],
  };
  const stems: string[] = [];
  for (const [name, assigned] of Object.entries(groups)) {
    const journey = readFileSync(new URL(`../tests/background-${name}.spec.ts`, import.meta.url), "utf8");
    const actual = [...journey.matchAll(/\bcaptureBackground\(\s*\w+,\s*"([\w-]+)"/g)].map((m) => m[1]);

    expect(actual.sort()).toEqual(assigned.sort());
    stems.push(...assigned);
  }
  expect(stems.sort()).toEqual([...BACKGROUND_SCREENS].sort());
});
