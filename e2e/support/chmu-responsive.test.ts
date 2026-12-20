import { expect, it } from "vitest";
import { DEFAULT_CAPABILITIES } from "../../packages/contracts/src/bot-capabilities";
import {
  accountOwnerGroups,
  agentScenarios,
  allWidths,
  browserProfiles,
  mainProfiles,
  webCaseKey,
  webCases,
} from "./chmu-matrix";
import { checkGeometry } from "./chmu-responsive";

it("enumerates every branch and the full pair of desktop and phone environments", () => {
  expect(new Set(agentScenarios).size).toBe(agentScenarios.length);
  expect(allWidths).toEqual([320, 390, 480, 639, 640, 767, 768, 1023, 1024, 1279, 1280, 1440]);
  expect(mainProfiles).toHaveLength(16);
  for (const scenario of [
    "files-history",
    "account-activity",
    "remembered-permissions",
    "permission-revoked",
    "reliability",
    "follow-ups",
    "missions",
    "pulse",
    "routines",
    "context",
    "steer",
    "quorum",
    "human-only",
    "rich-replies",
    "forms",
    "isolated-preview",
    "delegation",
    "sharing",
    "meetings",
    "personal-usage",
    "dock",
    "detached",
    "stale-member",
  ])
    expect(agentScenarios).toContain(scenario);
  const cases = webCases();
  expect(new Set(cases.map(webCaseKey)).size).toBe(cases.length);
  for (const branch of agentScenarios) {
    expect(
      cases.filter(
        (row) => row.branch === branch && row.surface === "browser" && [390, 1440].includes(row.width),
      ),
    ).toHaveLength(16);
  }
  expect(
    cases.filter((row) => row.surface === "electron" && row.width === 480).map((row) => row.branch),
  ).toContain("detached");
  expect(
    cases
      .filter((row) => row.surface === "electron")
      .map(({ branch, width, height }) => [branch, width, height]),
  ).toEqual([
    ["dock", 1024, 800],
    ["detached", 480, 760],
  ]);
});
it("keeps every four-turn account review within its synthetic owner's normal daily allowance", () => {
  const limit = DEFAULT_CAPABILITIES.personal.dailyLimit;
  for (const mobile of [false, true]) {
    const profiles = browserProfiles.filter((row) => row.width < 1024 === mobile);
    expect(profiles.length * 4).toBeGreaterThan(limit);
    const groups = accountOwnerGroups(profiles);
    expect(groups.map((rows) => rows.length)).toEqual(mobile ? [4, 4, 7] : [4, 4, 3]);
    expect(groups.flat()).toEqual(profiles);
    for (const group of groups) {
      expect(group.length).toBeGreaterThan(0);
      expect(group.length * 4).toBeLessThanOrEqual(limit);
    }
  }
  const selected = mainProfiles.filter((row) => row.width === 390 && row.text === 200);
  expect(accountOwnerGroups(selected).map((rows) => rows.length)).toEqual([2, 2]);
});

it("rejects overflow, obscured controls, exposed backgrounds and an unmeasured hit box", () => {
  const ok = {
    width: 390,
    viewportHeight: 510,
    scrollWidth: 390,
    x: 24,
    y: 351,
    height: 44,
    widthPx: 44,
    visible: true,
    focused: true,
    occluded: false,
    backgroundInert: true,
    focusable: true,
    safeTop: 14,
    safeBottom: 18,
  };
  expect(() => checkGeometry(ok)).not.toThrow();
  for (const unsafe of [
    { widthPx: 43 },
    { height: 0 },
    { x: -1 },
    { x: 370 },
    { y: 2 },
    { y: 480 },
    { visible: false },
    { occluded: true },
    { focused: false },
    { focusable: false },
    { backgroundInert: false },
    { scrollWidth: 393 },
    { height: NaN },
    { viewportHeight: 0 },
  ])
    expect(() => checkGeometry({ ...ok, ...unsafe })).toThrow();
});
