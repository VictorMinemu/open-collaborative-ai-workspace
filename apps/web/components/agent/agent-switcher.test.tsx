import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Agent, PersonalAgent } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { agentKeys } from "@/lib/agent-queries";
import { queryKeys } from "@/lib/queries";
import { AgentColorDot } from "./agent-color-dot";
import {
  AgentSwitcher,
  AgentSwitcherSheetBody,
  agentCreated,
  capNote,
  switcherLabel,
  switcherOptions,
  switchHref,
} from "./agent-switcher";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined, replace: () => undefined }),
  usePathname: () => "/agent",
  useParams: () => ({}),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

/**
 * The agent switcher (07.23 D-08, UI-SPEC § 3.1-3.2): the person's agents by colour and name, New agent under the cap,
 * Agent settings, the cap note. Static markup in node plus the pure model both surfaces (dropdown ≥ 640, sheet below)
 * render from.
 */

const ATLAS = "01a11635-d6e7-7c87-9f17-0000000000a1";
const NOVA = "01a11635-d6e7-7c87-9f17-0000000000a2";
const DM = "01a11635-d6e7-7c87-9f17-0000000000d1";

function agent(over: Partial<PersonalAgent> & Pick<PersonalAgent, "id" | "name">): PersonalAgent {
  return { avatarUrl: null, color: "indigo", status: "ready", dmId: null, unreadChats: 0, ...over };
}

// Atlas is turned off, Nova (the current one) has two chats with something unread. The API orders by name.
const atlas = agent({ id: ATLAS, name: "Atlas", status: "disabled", color: "emerald", avatarUrl: "🦉" });
const nova = agent({ id: NOVA, name: "Nova", unreadChats: 2, color: "rose" });

function render(el: ReactElement, qc = new QueryClient()): string {
  return renderToStaticMarkup(<QueryClientProvider client={qc}>{el}</QueryClientProvider>);
}

function tagsOf(html: string, testId: string): string[] {
  return html.match(new RegExp(`<[a-z]+[^>]*data-testid="${testId}"[^>]*>`, "g")) ?? [];
}

beforeEach(() => {
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
});

describe("AgentColorDot", () => {
  it("is an 8 px decorative dot in the agent's colour", () => {
    const html = renderToStaticMarkup(<AgentColorDot color="rose" className="ring-2" />);
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain("size-2");
    expect(html).toContain("rounded-full");
    expect(html).toContain("ring-2");
    expect(html).toContain("background-color:var(--agent-rose)");
  });
});

describe("the switcher's model", () => {
  it("names the trigger after the current agent", () => {
    expect(switcherLabel("Nova")).toBe("Agent: Nova. Switch agent");
  });

  it("lists the agents by name, the current one checked, with unread and turned-off state", () => {
    const options = switcherOptions([nova, atlas], NOVA);
    expect(options.map((o) => o.name)).toEqual(["Atlas", "Nova"]);
    const [a, n] = options;
    expect(a).toMatchObject({ id: ATLAS, checked: false, off: true, unread: 0, label: "Atlas, turned off" });
    expect(n).toMatchObject({
      id: NOVA,
      checked: true,
      off: false,
      unread: 2,
      label: "Nova, 2 unread chats",
    });
  });

  it("says one unread chat in the singular", () => {
    const [only] = switcherOptions([agent({ id: NOVA, name: "Nova", unreadChats: 1 })], ATLAS);
    expect(only?.label).toBe("Nova, 1 unread chat");
  });

  it("hides the current agent's pill when its open chat is the only unread one", () => {
    const one = agent({ id: NOVA, name: "Nova", unreadChats: 1 });
    expect(switcherOptions([one], NOVA, true)[0]?.unread).toBe(0);
    expect(switcherOptions([one], NOVA, false)[0]?.unread).toBe(1);
    // Another chat is unread too: the pill stays.
    expect(switcherOptions([nova], NOVA, true)[0]?.unread).toBe(2);
    // Only the current agent's open chat counts.
    expect(switcherOptions([one], ATLAS, true)[0]?.unread).toBe(1);
  });

  it("explains the cap only when the person holds agents and is at it", () => {
    expect(capNote({ max: 3, count: 3, canCreate: false })).toBe("You can have up to 3 agents.");
    expect(capNote({ max: 1, count: 1, canCreate: false })).toBe("You can have 1 agent.");
    // Under the cap but not allowed (bot.create_personal denied): nothing to explain (N2).
    expect(capNote({ max: 3, count: 2, canCreate: false })).toBeNull();
    expect(capNote({ max: 3, count: 2, canCreate: true })).toBeNull();
  });

  it("navigates to another agent and stays on the current one", () => {
    expect(switchHref(ATLAS, NOVA)).toBe(`/agent/${ATLAS}`);
    expect(switchHref(NOVA, NOVA)).toBeNull();
  });
});

describe("New agent", () => {
  it("refreshes the agents, toasts '{name} is ready' and opens the new agent's first chat", async () => {
    const qc = new QueryClient();
    const refetch = vi.spyOn(qc, "refetchQueries").mockResolvedValue(undefined);
    const invalidate = vi.spyOn(qc, "invalidateQueries").mockResolvedValue(undefined);
    const push = vi.fn();
    await agentCreated(qc, { push }, { agent: { id: ATLAS, name: "Orion" } as Agent, dmId: DM });
    expect(refetch).toHaveBeenCalledWith({ queryKey: agentKeys.personal });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.me });
    expect(toast.success).toHaveBeenCalledWith("Orion is ready");
    expect(push).toHaveBeenCalledWith(`/agent/${ATLAS}/c/${DM}`);
  });
});

describe("the trigger (≥ 640)", () => {
  it("is the agent's avatar, colour dot and name, named 'Agent: {name}. Switch agent'", () => {
    const html = render(<AgentSwitcher agents={[atlas, nova]} current={nova} max={3} canCreate />);
    const [trigger] = tagsOf(html, "agent-switcher");
    expect(trigger).toBeDefined();
    expect(trigger).toContain('aria-label="Agent: Nova. Switch agent"');
    expect(trigger).toContain('aria-haspopup="menu"');
    expect(trigger).toContain("h-9");
    expect(trigger).toContain("max-lg:h-11");
    expect(trigger).toContain("scroll-my-1");
    expect(trigger).toContain("max-w-[13rem]");
    expect(html).toContain("background-color:var(--agent-rose)");
    expect(html).toContain(">Nova<");
  });

  it("the dropdown is the Base UI radio menu, w-72, with the spec's test ids", () => {
    const source = readFileSync(join(__dirname, "agent-switcher.tsx"), "utf8");
    expect(source).toMatch(/DropdownMenuRadioGroup value=\{current\.id\}/);
    expect(source).toMatch(/data-testid="agent-switcher-menu"/);
    expect(source).toMatch(/className="w-72"/);
    expect(source).toMatch(/useSheetSurface\(\)/);
  });
});

/** 07.26-09 Task 1 (D-18; UI-SPEC R19): the agent menu reaches the Import page. */
describe("Import from another assistant (R19)", () => {
  it("the AgentSwitcher menu has 'Import from another assistant' (agent-menu-import) after Agent settings", () => {
    const source = readFileSync(join(__dirname, "agent-switcher.tsx"), "utf8");
    const menu = source.slice(source.indexOf("<Menu.Root"), source.indexOf("</Menu.Root>"));
    const settings = menu.indexOf('data-testid="agent-settings"');
    const item = menu.indexOf('data-testid="agent-menu-import"');
    expect(settings).toBeGreaterThan(-1);
    expect(item).toBeGreaterThan(settings);
    expect(menu.slice(item, menu.indexOf("</DropdownMenuItem>", item))).toMatch(
      /className="max-lg:min-h-11"[\s\S]*<Import \/>[\s\S]*Import from another assistant/,
    );
    expect(source).toMatch(/router\.push\(importPath\(current\.id\)\)/);
  });
});

describe("the sheet body (< 640)", () => {
  const base = {
    options: switcherOptions([atlas, nova], NOVA),
    creating: false,
    onPick: () => undefined,
    onNewAgent: () => undefined,
    onSettings: () => undefined,
  };

  it("lists the agents with their state, then New agent and Agent settings, in 48 px rows", () => {
    const html = renderToStaticMarkup(<AgentSwitcherSheetBody {...base} canCreate note={null} />);
    const options = tagsOf(html, "agent-option");
    expect(options).toHaveLength(2);
    expect(options[0]).toContain(`data-agent-id="${ATLAS}"`);
    expect(options[0]).toContain('aria-label="Atlas, turned off"');
    expect(options[0]).not.toContain("aria-current");
    expect(options[1]).toContain('aria-label="Nova, 2 unread chats"');
    expect(options[1]).toContain('aria-current="true"');
    for (const row of options) expect(row).toContain("h-12");
    expect(html).toContain("Turned off");
    expect(html).toContain('data-count="2"');
    expect(tagsOf(html, "agent-new-agent")).toHaveLength(1);
    expect(html).toContain("New agent");
    expect(tagsOf(html, "agent-settings")).toHaveLength(1);
    expect(html).toContain("Agent settings");
    expect(html).not.toContain("You can have");
  });

  it("the sheet body shows the Import row when onImport is given, in a 48 px row, and not otherwise", () => {
    const html = renderToStaticMarkup(
      <AgentSwitcherSheetBody {...base} canCreate note={null} onImport={() => undefined} />,
    );
    const rows = tagsOf(html, "agent-menu-import");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain("h-12");
    expect(rows[0]).toContain("data-surface-item");
    expect(html).toContain("Import from another assistant");
    expect(html.indexOf('data-testid="agent-menu-import"')).toBeGreaterThan(
      html.indexOf('data-testid="agent-settings"'),
    );
    const without = renderToStaticMarkup(<AgentSwitcherSheetBody {...base} canCreate note={null} />);
    expect(tagsOf(without, "agent-menu-import")).toHaveLength(0);
    expect(without).not.toContain("Import from another assistant");
  });

  it("shows Creating… while the new agent is being made", () => {
    const html = renderToStaticMarkup(<AgentSwitcherSheetBody {...base} canCreate creating note={null} />);
    expect(html).toContain("Creating…");
    expect(html).not.toContain("New agent");
  });

  it("at the cap: no New agent, the note instead", () => {
    const html = renderToStaticMarkup(
      <AgentSwitcherSheetBody {...base} canCreate={false} note="You can have up to 3 agents." />,
    );
    expect(tagsOf(html, "agent-new-agent")).toHaveLength(0);
    expect(html).toContain("You can have up to 3 agents.");
    expect(tagsOf(html, "agent-settings")).toHaveLength(1);
  });

  it("denied: neither New agent nor a note", () => {
    const html = renderToStaticMarkup(<AgentSwitcherSheetBody {...base} canCreate={false} note={null} />);
    expect(tagsOf(html, "agent-new-agent")).toHaveLength(0);
    expect(html).not.toContain("You can have");
  });
});
