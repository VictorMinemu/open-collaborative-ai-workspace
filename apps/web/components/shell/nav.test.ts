import type { MeResponse, Permission } from "@ocw/contracts";
import { Puzzle, Sparkles } from "lucide-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type * as ApprovalQueriesModule from "@/lib/approval-queries";
import {
  activeItem,
  agentNavName,
  agentUnreadLabel,
  immersiveRoute,
  isActive,
  isVisible,
  NAV_ITEMS,
  visibleNavItems,
} from "./nav";
import { NavLinkView, NavList } from "./nav-list";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/chat",
  useSearchParams: () => new URLSearchParams(),
}));

/** The organization-scope decisions `NavList` filters by (`usePermissionCheck`); a test denies grains here. */
const perms = vi.hoisted(() => ({ denied: new Set<string>() }));
vi.mock("@/lib/permissions", () => ({
  usePermissionCheck: () => (p: Permission) => !perms.denied.has(p),
}));
// The live counts behind the badges and the dot read no server in these tests.
vi.mock("@/lib/approval-queries", async (importOriginal) => ({
  ...(await importOriginal<typeof ApprovalQueriesModule>()),
  usePendingActionApprovalCount: () => 0,
  usePendingApprovalCount: () => 0,
}));
vi.mock("@/lib/agent-queries", () => ({ useAgentUnreadChats: () => 0 }));
vi.mock("@/lib/inbox-queries", () => ({ useAgentNeedsYou: () => 0 }));

/** The main destinations keep their order across the rail and drawer. */
describe("NAV_ITEMS", () => {
  it("prioritizes the four workspace destinations and keeps Teams for every member", () => {
    expect(NAV_ITEMS.filter((i) => i.primary).map((i) => i.id)).toEqual([
      "agent",
      "chat",
      "work-zone",
      "mini-apps",
    ]);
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

  it("keeps the current page and live counts reachable when Tools is folded", () => {
    const view = (id: string, count: number) =>
      renderToStaticMarkup(
        createElement(NavLinkView, {
          item: NAV_ITEMS.find((i) => i.id === id)!,
          collapsed: false,
          folded: true,
          count,
          waiting: 0,
        }),
      );
    expect(view("memory", 0)).toBe("");
    expect(view("memory", 2)).toContain("nav-memory-count");
    expect(view("approvals", 3)).toContain("nav-approvals-count");
    expect(view("chat", 0)).toContain('aria-current="page"');
  });

  it("has unique ids (they are the nav-<id> test ids)", () => {
    const ids = NAV_ITEMS.map((i) => i.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

/** 07.23 D-01, R1, U-9: the Agent entry, its visibility from `/me` on first paint and its unread badge. */
describe("the Agent entry", () => {
  it("distinguishes team conversations, personal assistance, specialists and action reviews", () => {
    for (const [id, label] of [
      ["chat", "Team chat"],
      ["agent", "My Alter"],
      ["bots", "Specialists"],
      ["approvals", "Action reviews"],
    ]) {
      expect(NAV_ITEMS.find((item) => item.id === id)?.label).toBe(label);
    }
  });
  const agent = NAV_ITEMS.find((i) => i.id === "agent");
  if (!agent) throw new Error("agent entry missing");
  const me = (personalAgents?: MeResponse["personalAgents"]) => ({ personalAgents }) as MeResponse;

  it("links to /agent with the Sparkles icon and the unread-chats badge, for every role", () => {
    expect(agent).toMatchObject({
      id: "agent",
      label: "My Alter",
      href: "/agent",
      badge: "agentUnreadChats",
    });
    expect(agent.icon).toBe(Sparkles);
    expect(agent.permission).toBeUndefined();
    expect(agent.secondary).toBeUndefined();
  });

  it("keeps the team inbox reachable when the personal agent cap is zero", () => {
    const visible = (p?: MeResponse["personalAgents"]) => isVisible(agent, me(p));
    expect(visible({ count: 0, max: 0, canCreate: false, unreadChats: 0 })).toBe(true);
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

/**
 * 07.24 D-01, D-04 (UI-SPEC § 4.3, R12): the Agent entry keeps its unread-chats count and adds a dot while something
 * waits for the person's decision; its name says both in words.
 */
describe("the Agent entry › waiting for you", () => {
  const agent = NAV_ITEMS.find((i) => i.id === "agent");
  if (!agent) throw new Error("agent entry missing");
  const view = (p: { count: number; waiting: number; collapsed?: boolean }) =>
    renderToStaticMarkup(
      createElement(NavLinkView, {
        item: agent,
        collapsed: p.collapsed ?? false,
        count: p.count,
        waiting: p.waiting,
      }),
    );
  const linkOf = (html: string) => html.match(/<a [^>]*data-testid="nav-agent"[^>]*>/)?.[0] ?? "";

  it("declares the needs-you dot beside its unread badge; no other entry has a dot", () => {
    expect(agent).toMatchObject({ dot: "agentNeedsYou", badge: "agentUnreadChats" });
    expect(NAV_ITEMS.filter((i) => i.dot).map((i) => i.id)).toEqual(["agent"]);
  });

  it("names unread chats and waiting items in words, each capped at 99+", () => {
    expect(agentNavName("Agent", 3, 2)).toBe("Agent, 3 unread chats, 2 waiting for you");
    expect(agentNavName("Agent", 0, 1)).toBe("Agent, 1 waiting for you");
    expect(agentNavName("Agent", 1, 0)).toBe(agentUnreadLabel("Agent", 1));
    expect(agentNavName("Agent", 0, 0)).toBe("Agent");
    expect(agentNavName("Agent", 120, 150)).toBe("Agent, 99+ unread chats, 99+ waiting for you");
  });

  it("shows the dot, hidden from screen readers, next to the unchanged count", () => {
    const out = view({ count: 3, waiting: 2 });
    expect(out).toMatch(
      /<span [^>]*aria-hidden="true"[^>]*data-testid="nav-agent-needs-you"|data-testid="nav-agent-needs-you"[^>]*aria-hidden="true"/,
    );
    expect(out).toContain("bg-amber-600");
    expect(out).toContain("dark:bg-amber-400");
    expect(out).toMatch(/data-testid="nav-agent-count"[^>]*>3</);
    expect(linkOf(out)).toContain('aria-label="My Alter, 3 unread chats, 2 waiting for you"');
  });

  it("shows no dot with nothing waiting, and the name is the unread one", () => {
    const out = view({ count: 3, waiting: 0 });
    expect(out).not.toContain("nav-agent-needs-you");
    expect(linkOf(out)).toContain('aria-label="My Alter, 3 unread chats"');
  });

  it("names the waiting items alone when nothing is unread, with no count badge", () => {
    const out = view({ count: 0, waiting: 1 });
    expect(out).toContain('data-testid="nav-agent-needs-you"');
    expect(out).not.toContain("nav-agent-count");
    expect(linkOf(out)).toContain('aria-label="My Alter, 1 waiting for you"');
  });

  it("keeps the dot on the collapsed rail, below the count when both show", () => {
    const dotOf = (html: string) =>
      html.match(/<span [^>]*data-testid="nav-agent-needs-you"[^>]*>/)?.[0] ?? "";
    const alone = view({ count: 0, waiting: 2, collapsed: true });
    expect(dotOf(alone)).toContain("-top-0.5");
    expect(linkOf(alone)).toContain('aria-label="My Alter, 2 waiting for you"');
    const both = view({ count: 3, waiting: 2, collapsed: true });
    expect(dotOf(both)).toContain("-bottom-0.5");
    expect(both).toContain('data-testid="nav-agent-count"');
    expect(linkOf(both)).toContain('aria-label="My Alter, 3 unread chats, 2 waiting for you"');
    expect(dotOf(view({ count: 3, waiting: 2 }))).toContain("-top-0.5");
  });

  it("is a 44 px target below 1024, where the drawer and the tablet rail are touched (07.24-40)", () => {
    for (const collapsed of [false, true]) {
      expect(linkOf(view({ count: 1, waiting: 1, collapsed }))).toMatch(/class="[^"]*\bmax-lg:min-h-11\b/);
    }
  });

  it("leaves every other entry's name and badge as they were", () => {
    const memory = NAV_ITEMS.find((i) => i.id === "memory");
    if (!memory) throw new Error("memory entry missing");
    const out = renderToStaticMarkup(
      createElement(NavLinkView, { item: memory, collapsed: false, count: 2, waiting: 0 }),
    );
    expect(out).not.toContain("needs-you");
    expect(out).toContain('aria-label="Memory, 2 proposals to review"');
  });
});

/** 07.27 (D-10, D-15, D-19; UI-SPEC R1, U-1): Skills first under Tools, hidden when the Skills module is off. */
describe("the Skills entry", () => {
  const me = { personalAgents: undefined } as MeResponse;
  const rendered = () => renderToStaticMarkup(createElement(NavList, { me }));

  it("Skills leads Tools and hides when the module is off", () => {
    const ids = NAV_ITEMS.map((i) => i.id);
    expect(ids[ids.indexOf("mini-apps") + 1]).toBe("skills");
    const skills = NAV_ITEMS.find((i) => i.id === "skills");
    expect(skills).toMatchObject({ id: "skills", label: "Skills", href: "/skills", permission: "skill.use" });
    expect(skills?.icon).toBe(Puzzle);
    // No badge and no dot: offers arrive as notices (UI-SPEC B2).
    expect(skills?.badge).toBeUndefined();
    expect(skills?.dot).toBeUndefined();
    expect(skills?.secondary).toBeUndefined();

    perms.denied.clear();
    const on = rendered();
    expect(on).toContain('data-testid="nav-skills"');
    expect(on).toContain('href="/skills"');

    // A module deny removes the entry grain at organization scope, so `can("skill.use")` answers false.
    perms.denied.add("skill.use");
    try {
      const off = rendered();
      expect(off).not.toContain('data-testid="nav-skills"');
      expect(off).toContain('data-testid="nav-chat"');
    } finally {
      perms.denied.clear();
    }
  });

  it("is active under /skills/* only", () => {
    const skills = NAV_ITEMS.find((i) => i.id === "skills");
    if (!skills) throw new Error("skills entry missing");
    expect(isActive(skills, "/skills")).toBe(true);
    expect(isActive(skills, "/skills/abc")).toBe(true);
    expect(isActive(skills, "/skillset")).toBe(false);
    expect(activeItem("/skills/abc")?.id).toBe("skills");
  });
});

describe("the private Messaging entry", () => {
  const me = { personalAgents: undefined } as MeResponse;
  it("admits explicit readers and dispatchers independently and hides from a manager without either", () => {
    try {
      const render = () => renderToStaticMarkup(createElement(NavList, { me }));
      for (const denied of ["messaging.assign", "messaging.read"]) {
        perms.denied.clear();
        perms.denied.add(denied);
        expect(render()).toContain('href="/messaging"');
      }
      perms.denied.add("messaging.assign");
      expect(render()).not.toContain('href="/messaging"');
      expect(activeItem("/messaging")?.id).toBe("messaging");
      expect(activeItem("/settings/messaging")?.id).toBe("settings");
    } finally {
      perms.denied.clear();
    }
  });
});

it("shows Mini apps on the rail and mobile menu only with module access and keeps existing destinations", () => {
  const item = activeItem("/mini-apps/authorised");
  expect(item).toMatchObject({
    id: "mini-apps",
    permission: "mini_app.use",
    label: "Mini apps",
    href: "/mini-apps",
  });
  const nav = () =>
    renderToStaticMarkup(createElement(NavList, { me: { personalAgents: undefined } as MeResponse }));
  expect(nav()).toContain('href="/mini-apps"');
  perms.denied.add("mini_app.use");
  try {
    expect(nav()).not.toContain('href="/mini-apps"');
    expect(nav()).toContain('href="/chat"');
    expect(nav()).toContain('href="/skills"');
  } finally {
    perms.denied.clear();
  }
});

/**
 * Phase 35 (D-09): the rail, the drawer and the tour read one visibility rule. `visibleNavItems` is the predicate NavList
 * used inline before the phase, so every permission set yields exactly the same entries.
 */
describe("visibleNavItems", () => {
  /** The inline filter NavList had before 35-03, kept here verbatim as the reference. */
  const before = (can: (p: Permission) => boolean, me: MeResponse, secondary = false) =>
    NAV_ITEMS.filter(
      (i) =>
        !!i.secondary === secondary &&
        (!i.permission || can(i.permission)) &&
        (!i.anyOf || i.anyOf.some(can)) &&
        isVisible(i, me),
    );
  const me = { personalAgents: undefined } as MeResponse;
  const only =
    (...allowed: Permission[]) =>
    (p: Permission) =>
      allowed.includes(p);
  const without =
    (...denied: Permission[]) =>
    (p: Permission) =>
      !denied.includes(p);
  const cases: [string, (p: Permission) => boolean][] = [
    ["every permission", () => true],
    [
      "none of the module grains",
      without("work_session.read", "mini_app.use", "skill.use", "memory.read", "bot.read"),
    ],
    ["only messaging.read", only("messaging.read")],
    ["no permission at all", () => false],
  ];

  it.each(cases)("matches the old inline filter with %s", (_name, can) => {
    expect(visibleNavItems(can, me).map((i) => i.id)).toEqual(before(can, me).map((i) => i.id));
    expect(visibleNavItems(can, me, { secondary: true }).map((i) => i.id)).toEqual(
      before(can, me, true).map((i) => i.id),
    );
  });

  it("drops an entry whose `visible` rule answers false for the member", () => {
    const hidden = NAV_ITEMS.map((i) => (i.id === "agent" ? { ...i, visible: () => false } : i));
    const can = () => true;
    // The same rule over a list where the Agent entry hides itself for this member.
    const ids = hidden
      .filter((i) => !i.secondary && (!i.visible || i.visible(me)))
      .map((i) => i.id)
      .filter((id) => id !== "agent");
    expect(visibleNavItems(can, me, { items: hidden }).map((i) => i.id)).toEqual(ids);
    expect(visibleNavItems(can, me, { items: hidden }).some((i) => i.id === "agent")).toBe(false);
  });

  it("returns only Settings for the secondary group", () => {
    expect(visibleNavItems(() => true, me, { secondary: true }).map((i) => i.id)).toEqual(["settings"]);
  });
});

/** Phase 35 (D-01): the onboarding stage is immersive only on `/agent/<id>/welcome`. */
describe("immersiveRoute", () => {
  const id = "0b6e4f2a-9c1d-4e7b-8a3f-5d2c1b0a9e8f";
  it("is true only for an agent's welcome page", () => {
    expect(immersiveRoute(`/agent/${id}/welcome`)).toBe(true);
    expect(immersiveRoute("/agent/welcome")).toBe(false);
    expect(immersiveRoute(`/agent/${id}/welcome/x`)).toBe(false);
    expect(immersiveRoute(`/agent/${id}/c/${id}`)).toBe(false);
    expect(immersiveRoute("/chat")).toBe(false);
    expect(immersiveRoute(`/agents/${id}/welcome`)).toBe(false);
  });
});
