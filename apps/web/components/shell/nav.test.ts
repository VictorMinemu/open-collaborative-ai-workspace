import type { MeResponse } from "@ocw/contracts";
import { BotMessageSquare } from "lucide-react";
import { describe, expect, it } from "vitest";
import { activeItem, agentUnreadLabel, isActive, isVisible, NAV_ITEMS } from "./nav";

/** The primary navigation (07.22 D-13): Teams is one tap away for every member, directly after Chat. */
describe("NAV_ITEMS", () => {
  it("keeps Chat first, then Agent (07.23 D-01), then Teams for every member", () => {
    expect(NAV_ITEMS.map((i) => i.id).slice(0, 3)).toEqual(["chat", "agent", "teams"]);
    const teams = NAV_ITEMS.find((i) => i.id === "teams");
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

/** 07.23 D-01, R1, U-9: the Agent entry, its visibility from `/me` on first paint and its unread badge. */
describe("the Agent entry", () => {
  const agent = NAV_ITEMS.find((i) => i.id === "agent");
  if (!agent) throw new Error("agent entry missing");
  const me = (personalAgents?: MeResponse["personalAgents"]) => ({ personalAgents }) as MeResponse;

  it("links to /agent with the BotMessageSquare icon and the unread-chats badge, for every role", () => {
    expect(agent).toMatchObject({ id: "agent", label: "Agent", href: "/agent", badge: "agentUnreadChats" });
    expect(agent.icon).toBe(BotMessageSquare);
    expect(agent.permission).toBeUndefined();
    expect(agent.secondary).toBeUndefined();
  });

  it("is hidden only when the organization's cap is 0 and the person has no agent", () => {
    const visible = (p?: MeResponse["personalAgents"]) => isVisible(agent, me(p));
    expect(visible({ count: 0, max: 0, canCreate: false, unreadChats: 0 })).toBe(false);
    expect(visible({ count: 1, max: 0, canCreate: false, unreadChats: 0 })).toBe(true);
    expect(visible({ count: 0, max: 3, canCreate: true, unreadChats: 0 })).toBe(true);
    expect(visible({ count: 0, max: 3, canCreate: false, unreadChats: 0 })).toBe(true);
    // An older API without the summary: shown (the section explains itself).
    expect(visible(undefined)).toBe(true);
  });

  it("is active under /agent/* only", () => {
    expect(isActive(agent, "/agent")).toBe(true);
    expect(isActive(agent, "/agent/x/c/y")).toBe(true);
    expect(isActive(agent, "/agents")).toBe(false);
    expect(activeItem("/agent/x/new")?.id).toBe("agent");
  });

  it("names its count in words, singular and plural, capped at 99+", () => {
    expect(agentUnreadLabel("Agent", 0)).toBe("Agent");
    expect(agentUnreadLabel("Agent", 1)).toBe("Agent, 1 unread chat");
    expect(agentUnreadLabel("Agent", 3)).toBe("Agent, 3 unread chats");
    expect(agentUnreadLabel("Agent", 120)).toBe("Agent, 99+ unread chats");
  });

  it("every other entry stays visible regardless of personal agents", () => {
    const off = me({ count: 0, max: 0, canCreate: false, unreadChats: 0 });
    for (const item of NAV_ITEMS.filter((i) => i.id !== "agent")) expect(isVisible(item, off)).toBe(true);
  });
});
