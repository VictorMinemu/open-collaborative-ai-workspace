import { RESEARCH_REFUSAL_CODES, WEB_PROVIDER_STATES, WEB_RESEARCH_REFUSAL_CODES } from "@ocw/contracts";
import { expect, it } from "vitest";
import { chainSteps, healthText, providerStateWord, refusalWord } from "./web-research-model";

it("providerStateWord maps the six states to UI-SPEC words", () => {
  const until = "2026-12-13T04:30:00Z";
  expect(WEB_PROVIDER_STATES.map((state) => providerStateWord(state, until))).toEqual([
    "Working",
    "Failing often",
    expect.stringMatching(/^Resting until .*\d/u),
    "No calls yet",
    "Off",
    "Not set up",
  ]);
});

it("healthText says '1 call' and '2 calls' and accounts for the four outcomes", () => {
  const health = { calls: 0, answered: 0, empty: 0, blocked: 0, errors: 0 };
  expect(healthText(health)).toBe("No calls in the last 7 days.");
  expect(healthText({ ...health, calls: 1, answered: 1 })).toContain("1 call");
  expect(healthText({ ...health, calls: 2, blocked: 1, errors: 1 })).toContain("2 calls");
  expect(healthText({ ...health, calls: 2, blocked: 1, errors: 1 })).toContain(
    "0 answered · 0 empty · 1 blocked · 1 error",
  );
});

it("chainSteps renders a parallel group as one step, keeping the server's order", () => {
  expect(
    chainSteps([
      { parallel: true, providers: ["github", "npm"] },
      { parallel: false, providers: ["searxng", "duckduckgo"] },
    ]),
  ).toEqual([["github", "npm"], ["searxng"], ["duckduckgo"]]);
  expect(chainSteps([{ parallel: true, providers: ["github", "npm"] }], new Set(["npm"]))).toEqual([
    ["github"],
  ]);
});

it("every web and research refusal has a word", () => {
  for (const code of [...WEB_RESEARCH_REFUSAL_CODES, ...RESEARCH_REFUSAL_CODES]) {
    expect(refusalWord(code)).toMatch(/\.$/);
  }
  expect(refusalWord("web_research_off")).toBe("Web search is off on this server.");
});

it("names the weekday when a provider rests into another day", () => {
  expect(providerStateWord("resting", "2032-02-10T18:00:00Z", Date.parse("2032-02-08T18:00:00Z"))).toMatch(
    /^Resting until [A-Za-z]{3} /,
  );
});
