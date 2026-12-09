import { describe, expect, it } from "vitest";
import { activeItem, isActive, NAV_ITEMS } from "./nav";

/** The primary navigation (07.22 D-13): Teams is one tap away for every member, directly after Chat. */
describe("NAV_ITEMS", () => {
  it("keeps Chat first and puts Teams right after it, for every member", () => {
    expect(NAV_ITEMS[0]?.id).toBe("chat");
    const teams = NAV_ITEMS[1];
    expect(teams).toMatchObject({ id: "teams", label: "Teams", href: "/teams" });
    expect(teams?.permission).toBeUndefined();
    expect(teams?.secondary).toBeUndefined();
  });

  it("marks Teams active on the list and on a team page", () => {
    const teams = NAV_ITEMS.find((i) => i.id === "teams");
    if (!teams) throw new Error("teams entry missing");
    expect(isActive(teams, "/teams")).toBe(true);
    expect(isActive(teams, "/teams/abc")).toBe(true);
    expect(isActive(teams, "/teamsx")).toBe(false);
    expect(activeItem("/teams/abc")?.id).toBe("teams");
  });

  it("has unique ids (they are the nav-<id> test ids)", () => {
    const ids = NAV_ITEMS.map((i) => i.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
