import type { AgentChatSummary } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AiChatTitleInput, commitChatTitle, titleToSave } from "@/components/ai-chat/ai-chat-header";
import { updateAiChat } from "@/lib/ai-chat-queries";
import { AgentChatHeader } from "./agent-chat-header";
import {
  agentChatActions,
  agentChatMenuItems,
  agentChatMenuTestId,
  archiveDestination,
  nextChatAfterArchive,
} from "./agent-chat-menu";

/**
 * 07.23-23 (D-04, D-05, R5; UI-SPEC § 4.4, § 5.1, § 5.2): the open chat's header renames in place, changes the emoji and
 * opens the chat menu, whose items are one shared set the row menu (plan 28) reuses. Static markup in node, and the
 * menu's actions as the functions the menu runs (toasts, Undo, rollback sentences).
 */

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
vi.mock("@/lib/ai-chat-queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai-chat-queries")>()),
  updateAiChat: vi.fn(async () => undefined),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/agent",
  useSearchParams: () => new URLSearchParams(),
}));

afterEach(() => {
  vi.mocked(toast).mockReset();
  vi.mocked(toast.success).mockReset();
  vi.mocked(toast.error).mockReset();
  vi.mocked(updateAiChat).mockClear();
});

const AGENT = { id: "00000000-0000-4000-8000-0000000000a1", name: "Nova", color: "violet", status: "active" };

function chat(over: Partial<AgentChatSummary> = {}): AgentChatSummary {
  return {
    id: "00000000-0000-4000-8000-0000000000c1",
    agentId: AGENT.id,
    title: "Q1 launch plan",
    titleSource: "auto",
    emoji: "target",
    pinnedAt: null,
    archived: false,
    lastActivityAt: "2026-12-09T09:12:00.000Z",
    unread: false,
    running: false,
    openedByAgent: false,
    isFirstChat: false,
    ...over,
  };
}

function wrap(node: ReactNode): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false } } });
  return renderToStaticMarkup(<QueryClientProvider client={qc}>{node}</QueryClientProvider>);
}

const noop = () => {};
const actionsStub = {
  togglePin: noop,
  rename: noop,
  emoji: noop,
  toggleUnread: noop,
  toggleArchive: noop,
};

// ---------------------------------------------------------------- AiChatTitleInput.onSave (R5)

describe("AiChatTitleInput with and without onSave (R5)", () => {
  it("saves the trimmed title, never an empty or unchanged one", () => {
    expect(titleToSave("  Supplier contract  ", "Q1 launch plan")).toBe("Supplier contract");
    expect(titleToSave("   ", "Q1 launch plan")).toBeNull();
    expect(titleToSave("Q1 launch plan ", "Q1 launch plan")).toBeNull();
  });

  it("with onSave the title goes there and never to updateAiChat", async () => {
    const onSave = vi.fn(async () => undefined);
    await commitChatTitle(new QueryClient(), "c1", "Supplier contract", onSave);
    expect(onSave).toHaveBeenCalledExactlyOnceWith("Supplier contract");
    expect(updateAiChat).not.toHaveBeenCalled();
  });

  it("without onSave it is the AI chat rename, as before", async () => {
    const qc = new QueryClient();
    await commitChatTitle(qc, "c1", "Supplier contract");
    expect(updateAiChat).toHaveBeenCalledExactlyOnceWith(qc, "c1", { title: "Supplier contract" });
  });

  it("a refused rename toasts Couldn't rename the chat", async () => {
    await commitChatTitle(new QueryClient(), "c1", "x", async () => {
      throw new Error("nope");
    });
    expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toBe("Couldn't rename the chat");
  });

  it("the field takes a test id and holds 80 characters", () => {
    const html = wrap(
      <AiChatTitleInput
        chat={{ id: "c1", title: "Q1 launch plan" }}
        onDone={noop}
        onSave={noop}
        testId="agent-chat-title-input"
      />,
    );
    expect(html).toContain('data-testid="agent-chat-title-input"');
    expect(html).toContain('maxLength="80"');
    expect(html).toContain('value="Q1 launch plan"');
  });
});

// ---------------------------------------------------------------- the shared items (§ 4.4, § 5.2)

describe("the chat menu's items (one shared set)", () => {
  it("come in order with separators after Archive and before Agent settings", () => {
    const items = agentChatMenuItems(chat(), { ...actionsStub, settings: noop });
    expect(items.map((i) => i.id)).toEqual(["archive", "pin", "rename", "emoji", "unread", "settings"]);
    expect(items.map((i) => i.label)).toEqual([
      "Archive",
      "Pin to top",
      "Rename",
      "Change icon",
      "Mark as unread",
      "Agent settings",
    ]);
    expect(items.filter((i) => i.separatorBefore).map((i) => i.id)).toEqual(["pin", "settings"]);
  });

  it("below 1024 px the header adds Memory before Agent settings, so a phone still reaches the memory panel (07.23-35)", () => {
    const memory = vi.fn();
    const items = agentChatMenuItems(chat(), { ...actionsStub, memory, settings: noop });
    expect(items.map((i) => i.id)).toEqual([
      "archive",
      "pin",
      "rename",
      "emoji",
      "unread",
      "memory",
      "settings",
    ]);
    const row = items.find((i) => i.id === "memory");
    expect(row?.label).toBe("Memory");
    expect(items.filter((i) => i.separatorBefore).map((i) => i.id)).toEqual(["pin", "memory"]);
    row?.onSelect();
    expect(memory).toHaveBeenCalledTimes(1);
    expect(agentChatMenuTestId("agent-chat", "memory")).toBe("agent-chat-memory");
  });

  it("the row menu has no Agent settings", () => {
    expect(agentChatMenuItems(chat(), actionsStub).map((i) => i.id)).toEqual([
      "archive",
      "pin",
      "rename",
      "emoji",
      "unread",
    ]);
  });

  it("labels follow the chat: Unpin from top, Mark as read, Restore", () => {
    const items = agentChatMenuItems(
      chat({ pinnedAt: "2026-12-09T08:00:00.000Z", unread: true, archived: true }),
      actionsStub,
    );
    expect(items.map((i) => i.label)).toEqual([
      "Restore",
      "Unpin from top",
      "Rename",
      "Change icon",
      "Mark as read",
    ]);
  });

  it("never offers to archive the agent's first chat, only to restore one that already was (ADR-0156)", () => {
    const items = agentChatMenuItems(chat({ isFirstChat: true }), { ...actionsStub, settings: noop });
    expect(items.map((i) => i.id)).toEqual(["pin", "rename", "emoji", "unread", "settings"]);
    expect(items[0]?.separatorBefore).toBe(false);
    const old = agentChatMenuItems(chat({ isFirstChat: true, archived: true }), actionsStub);
    expect(old[0]).toMatchObject({ id: "archive", label: "Restore" });
  });

  it("each item runs its action", () => {
    const togglePin = vi.fn();
    const rename = vi.fn();
    const emoji = vi.fn();
    const toggleUnread = vi.fn();
    const toggleArchive = vi.fn();
    const settings = vi.fn();
    const items = agentChatMenuItems(chat(), {
      togglePin,
      rename,
      emoji,
      toggleUnread,
      toggleArchive,
      settings,
    });
    for (const item of items) item.onSelect();
    for (const fn of [togglePin, rename, emoji, toggleUnread, toggleArchive, settings]) {
      expect(fn).toHaveBeenCalledTimes(1);
    }
  });

  it("test ids: agent-chat- in the header (the item is emoji-item beside the tile), agent-row- in the list", () => {
    const ids = ["archive", "pin", "rename", "emoji", "unread", "settings"] as const;
    expect(ids.map((id) => agentChatMenuTestId("agent-chat", id))).toEqual([
      "agent-chat-archive",
      "agent-chat-pin",
      "agent-chat-rename",
      "agent-chat-emoji-item",
      "agent-chat-unread",
      "agent-chat-settings",
    ]);
    expect(agentChatMenuTestId("agent-row", "emoji")).toBe("agent-row-emoji");
    expect(agentChatMenuTestId("agent-row", "pin")).toBe("agent-row-pin");
  });
});

// ---------------------------------------------------------------- actions (§ Copywriting, Menu toasts)

function deps(over: Partial<Parameters<typeof agentChatActions>[1]> = {}) {
  return {
    update: vi.fn(async () => undefined),
    markUnread: vi.fn(async () => undefined),
    markRead: vi.fn(async () => undefined),
    onArchived: vi.fn(),
    onRestored: vi.fn(),
    ...over,
  };
}
const refused = () => vi.fn(async () => Promise.reject(new Error("refused")));

describe("the menu's actions", () => {
  it("pin sets and clears the pin; a refusal toasts Couldn't pin the chat", async () => {
    const d = deps();
    await agentChatActions(chat(), d).togglePin();
    expect(d.update).toHaveBeenCalledWith({ pinned: true });
    await agentChatActions(chat({ pinnedAt: "2026-12-09T08:00:00.000Z" }), d).togglePin();
    expect(d.update).toHaveBeenLastCalledWith({ pinned: false });
    await agentChatActions(chat(), deps({ update: refused() })).togglePin();
    expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toBe("Couldn't pin the chat");
  });

  it("archive toasts Chat archived with Undo, which restores", async () => {
    const d = deps();
    await agentChatActions(chat(), d).toggleArchive();
    expect(d.update).toHaveBeenCalledExactlyOnceWith({ archived: true });
    expect(d.onArchived).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledTimes(1);
    const [message, options] = vi.mocked(toast).mock.calls[0] ?? [];
    expect(message).toBe("Chat archived");
    const action = (options as { action: { label: string; onClick: () => Promise<void> } }).action;
    expect(action.label).toBe("Undo");
    await action.onClick();
    expect(d.update).toHaveBeenLastCalledWith({ archived: false });
    await action.onClick();
    expect(d.onRestored).toHaveBeenCalledTimes(1);
  });

  it("a refused archive toasts Couldn't archive the chat and stays (the row rolls back)", async () => {
    const d = deps({ update: refused() });
    await agentChatActions(chat(), d).toggleArchive();
    expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toBe("Couldn't archive the chat");
    expect(d.onArchived).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
  });

  it("a refused Undo toasts Couldn't restore the chat", async () => {
    let calls = 0;
    const update = vi.fn(async () => {
      calls += 1;
      if (calls > 1) throw new Error("refused");
    });
    const d = deps({ update });
    await agentChatActions(chat(), d).toggleArchive();
    const options = vi.mocked(toast).mock.calls[0]?.[1] as unknown as {
      action: { onClick: () => Promise<void> };
    };
    await options.action.onClick();
    expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toBe("Couldn't restore the chat");
    expect(d.onRestored).not.toHaveBeenCalled();
  });

  it("unarchive toasts Chat restored; a refusal Couldn't restore the chat", async () => {
    const d = deps();
    await agentChatActions(chat({ archived: true }), d).toggleArchive();
    expect(d.update).toHaveBeenCalledExactlyOnceWith({ archived: false });
    expect(toast.success).toHaveBeenCalledWith("Chat restored");
    await agentChatActions(chat({ archived: true }), deps({ update: refused() })).toggleArchive();
    expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toBe("Couldn't restore the chat");
  });

  it("the emoji saves the key; a refusal toasts Couldn't change the icon", async () => {
    const d = deps();
    await agentChatActions(chat(), d).setEmoji("rocket");
    expect(d.update).toHaveBeenCalledExactlyOnceWith({ emoji: "rocket" });
    await agentChatActions(chat(), deps({ update: refused() })).setEmoji("rocket");
    expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toBe("Couldn't change the icon");
  });

  it("rename saves the title (the field toasts its own refusal)", async () => {
    const d = deps();
    await agentChatActions(chat(), d).rename("Supplier contract");
    expect(d.update).toHaveBeenCalledExactlyOnceWith({ title: "Supplier contract" });
    await expect(agentChatActions(chat(), deps({ update: refused() })).rename("x")).rejects.toThrow();
  });

  it("Mark as unread on a read chat, Mark as read on an unread one; a refusal Couldn't mark the chat", async () => {
    const d = deps();
    await agentChatActions(chat(), d).toggleUnread();
    expect(d.markUnread).toHaveBeenCalledTimes(1);
    expect(d.markRead).not.toHaveBeenCalled();
    await agentChatActions(chat({ unread: true }), d).toggleUnread();
    expect(d.markRead).toHaveBeenCalledTimes(1);
    await agentChatActions(chat(), deps({ markUnread: refused() })).toggleUnread();
    expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toBe("Couldn't mark the chat");
  });
});

describe("where archiving the open chat goes", () => {
  const a = chat({ id: "a", lastActivityAt: "2026-12-09T09:00:00.000Z" });
  const b = chat({ id: "b", lastActivityAt: "2026-12-09T08:00:00.000Z" });
  const p = chat({
    id: "p",
    lastActivityAt: "2026-12-08T08:00:00.000Z",
    pinnedAt: "2026-12-08T08:00:00.000Z",
  });

  it("the newest other chat, pinned or not, never an archived one", () => {
    expect(nextChatAfterArchive([p], [a, b], "a")?.id).toBe("b");
    expect(nextChatAfterArchive([p], [{ ...a, archived: true }, b], "b")?.id).toBe("p");
    expect(nextChatAfterArchive([], [a], "a")).toBeNull();
  });

  it("≥ 768: that chat, else New chat; < 768: the list", () => {
    expect(archiveDestination({ agentId: "x", next: b, desktop: true })).toBe("/agent/x/c/b");
    expect(archiveDestination({ agentId: "x", next: null, desktop: true })).toBe("/agent/x/new");
    expect(archiveDestination({ agentId: "x", next: b, desktop: false })).toBe("/agent/x");
  });
});

// ---------------------------------------------------------------- the header (§ 5.1)

describe("AgentChatHeader", () => {
  it("the title is a Rename button inside the h1, the tile a Change icon button, then Chat options", () => {
    const html = wrap(<AgentChatHeader agent={AGENT} chat={chat()} backHref={null} />);
    expect(html).toMatch(/<h1\b[^>]*>\s*<button\b[^>]*data-testid="agent-chat-title"/);
    expect(html).toMatch(
      /<button\b[^>]*title="Rename"[^>]*data-testid="agent-chat-title"|data-testid="agent-chat-title"[^>]*title="Rename"/,
    );
    expect(html).toContain("Q1 launch plan");
    expect(html).toMatch(/<button\b[^>]*aria-label="Change icon"[^>]*data-testid="agent-chat-emoji"/);
    expect(html).toContain('data-chat-icon="target"');
    expect(html).toContain("var(--agent-violet-soft");
    expect(html).toMatch(/<button\b[^>]*aria-label="Chat options"[^>]*data-testid="agent-chat-menu-button"/);
    expect(html.indexOf("agent-chat-emoji")).toBeLessThan(html.indexOf("agent-chat-title"));
    expect(html.indexOf("agent-chat-title")).toBeLessThan(html.indexOf("agent-chat-menu-button"));
    expect(html).not.toContain("agent-chat-archived-badge");
    expect(html).not.toContain("agent-back");
  });

  it("a pending automatic title reads New chat, muted", () => {
    const html = wrap(
      <AgentChatHeader agent={AGENT} chat={chat({ titleSource: "pending", title: "" })} backHref={null} />,
    );
    const title = /<button\b[^>]*data-testid="agent-chat-title"[^>]*>([^<]*)</.exec(html);
    expect(title?.[1]).toBe("New chat");
    expect(title?.[0]).toContain("text-muted-foreground");
  });

  it("archives in one tap beside the menu; Restore once archived; never the first chat (ADR-0156)", () => {
    const header = (over: Partial<AgentChatSummary>) =>
      wrap(<AgentChatHeader agent={AGENT} chat={chat(over)} backHref={null} />);
    const live = header({});
    expect(live).toMatch(/title="Archive"[^>]*data-testid="agent-chat-archive-button"/);
    expect(header({ archived: true })).toMatch(/title="Restore"[^>]*data-testid="agent-chat-archive-button"/);
    expect(header({ isFirstChat: true })).not.toContain("agent-chat-archive-button");
  });

  it("an archived chat shows the Archived badge after the title", () => {
    const html = wrap(<AgentChatHeader agent={AGENT} chat={chat({ archived: true })} backHref={null} />);
    expect(html).toContain('data-testid="agent-chat-archived-badge"');
    expect(html.indexOf("agent-chat-title")).toBeLessThan(html.indexOf("agent-chat-archived-badge"));
  });

  it("on a phone the back link comes first and every control is 44 px", () => {
    const html = wrap(<AgentChatHeader agent={AGENT} chat={chat()} backHref="/agent/x" />);
    expect(html.indexOf("agent-back")).toBeLessThan(html.indexOf("agent-chat-emoji"));
    const menu = /<button\b[^>]*data-testid="agent-chat-menu-button"[^>]*>/.exec(html)?.[0];
    expect(menu).toContain("max-lg:size-11");
  });

  it("the New chat screen: a plain tile and title, nothing to rename or open", () => {
    const html = wrap(<AgentChatHeader agent={AGENT} chat={null} backHref={null} />);
    expect(html).toContain("New chat");
    expect(html).not.toMatch(/<button\b[^>]*data-testid="agent-chat-title"/);
    expect(html).not.toContain("Change icon");
    expect(html).not.toContain("agent-chat-menu-button");
  });
});
