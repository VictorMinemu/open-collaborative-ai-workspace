import { describe, expect, it } from "vitest";
import { connectReturnOf, isSessionPath, PEOPLE_PATH, projectTabOf } from "./work-zone-routes";

/** R8: the Work Zone layout keeps a session open when its module turns off; the project pages are not sessions. */
describe("isSessionPath", () => {
  it("is a session id under /work-zone", () => {
    expect(isSessionPath("/work-zone/abc")).toBe(true);
    expect(isSessionPath("/work-zone/01a11635-d6e7-7c87-9f17-0000000000a1")).toBe(true);
  });

  it("is never the home, the projects index, a project page or a deeper path", () => {
    expect(isSessionPath("/work-zone")).toBe(false);
    expect(isSessionPath("/work-zone/")).toBe(false);
    expect(isSessionPath("/work-zone/projects")).toBe(false);
    expect(isSessionPath("/work-zone/projects/01a11635-d6e7-7c87-9f17-0000000000a1")).toBe(false);
    expect(isSessionPath("/work-zone/abc/def")).toBe(false);
    // 07.13.1.1 (Pitfall 9): the people view is a page, never a session kept open when the module turns off.
    expect(isSessionPath("/work-zone/people")).toBe(false);
    expect(isSessionPath("/work-zone/people/")).toBe(false);
    expect(isSessionPath("/chat/abc")).toBe(false);
  });
});

/** UI-SPEC "Project pages": `?tab=settings` deep-links Settings; an unknown tab falls back to Sessions. */
describe("projectTabOf", () => {
  it("reads settings and sessions, and falls back to sessions otherwise", () => {
    expect(projectTabOf("settings")).toBe("settings");
    expect(projectTabOf("sessions")).toBe("sessions");
    expect(projectTabOf(undefined)).toBe("sessions");
    expect(projectTabOf(null)).toBe("sessions");
    expect(projectTabOf("SETTINGS")).toBe("sessions");
    expect(projectTabOf("members")).toBe("sessions");
    expect(projectTabOf(["settings", "sessions"])).toBe("settings");
  });
});

describe("PEOPLE_PATH", () => {
  it("is the people view", () => {
    expect(PEOPLE_PATH).toBe("/work-zone/people");
  });
});

/** 07.42-17 (T-07.42-17-01): the way back from a sign-in names a card by its id, and nothing else is ever looked for. */
describe("connectReturnOf", () => {
  const ID = "5e5e5e5e-5555-4555-8555-555555555555";
  it("is the card's id", () => {
    expect(connectReturnOf(`?connect=${ID}`)).toBe(ID);
    expect(connectReturnOf(`?a=1&connect=${ID.toUpperCase()}`)).toBe(ID);
  });
  it("is nothing for any other value", () => {
    for (const search of [
      "",
      "?connect=",
      "?connect=x",
      `?connect=${ID}%22]`,
      `?connect=../${ID}`,
      `?other=${ID}`,
    ])
      expect(connectReturnOf(search), search).toBeNull();
  });
});
