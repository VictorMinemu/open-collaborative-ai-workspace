import type { AgentChatListResponse, AgentChatSummary } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { commitChatTitle } from "@/components/ai-chat/ai-chat-header";
import { agentKeys } from "@/lib/agent-queries";
import { api } from "@/lib/api";
import { inboxKeys } from "@/lib/approval-cache";
import { chatKeys } from "@/lib/chat-queries";
import { agentChatSections } from "./agent-chat-list";
import { type AgentChatMenuItemDescriptor, cachedActiveChats } from "./agent-chat-menu";
import { AgentChatRow, AgentChatRowRename } from "./agent-chat-row";

/**
 * 07.23-28 (D-04, D-05; UI-SPEC § 4.3, § 4.4, § Interaction (List), § Copywriting (Menu toasts)): every row of the list
 * carries the chat menu (`agent-chat-row-menu`, the header's item set with `agent-row-` test ids), opened by its options
 * button or a long press on phones, and renames or re-emojis the chat in place. Rendered to static markup in node, as
 * the web project's component tests do: the menu, the picker and the title field are recorded as their props, so the
 * test runs what a menu row, a pick or a rename runs, against a seeded query cache with the API mocked at its edge. The
 * DOM-only parts (focus, the sheet, the anchored popover, the real gesture) are the e2e spec `agent-row-menu.spec.ts`.
 */

const h = vi.hoisted(() => ({
  router: { push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() },
  surface: { sheet: false, desktop: true },
  links: [] as Record<string, unknown>[],
  menus: new Map<string, Record<string, unknown>>(),
  pickers: [] as Record<string, unknown>[],
  titleInputs: [] as Record<string, unknown>[],
}));

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
vi.mock("next/navigation", () => ({
  useRouter: () => h.router,
  usePathname: () => "/agent",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});
vi.mock("@/components/work-zone/control-surface", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/work-zone/control-surface")>()),
  useSheetSurface: () => h.surface.sheet,
}));
vi.mock("@/hooks/use-media-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/use-media-query")>()),
  useIsDesktop: () => h.surface.desktop,
}));
// The row's link: its props as the row passes them (the press handlers included), its markup as an anchor.
vi.mock("next/link", async () => {
  const { createElement } = await import("react");
  return {
    default: (props: Record<string, unknown> & { children?: ReactNode }) => {
      h.links.push(props);
      return createElement(
        "a",
        {
          href: props.href as string,
          className: props.className as string,
          "aria-label": props["aria-label"] as string | undefined,
          "aria-current": props["aria-current"] as "page" | undefined,
          "data-link": "row",
        },
        props.children,
      );
    },
  };
});
// The menu as its props (it opens in a DOM only): the items the row runs, the trigger as markup.
vi.mock("./agent-chat-menu", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./agent-chat-menu")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    AgentChatMenu: (props: Record<string, unknown> & { chat: { id: string }; trigger: ReactNode }) => {
      h.menus.set(props.chat.id, props);
      return createElement("div", { "data-menu": props.testId as string }, props.trigger);
    },
  };
});
vi.mock("./agent-emoji-picker", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent-emoji-picker")>()),
  AgentEmojiPicker: (props: Record<string, unknown>) => {
    h.pickers.push(props);
    return null;
  },
}));
vi.mock("@/components/ai-chat/ai-chat-header", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ai-chat/ai-chat-header")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    AiChatTitleInput: (props: Record<string, unknown> & { chat: { title: string } }) => {
      h.titleInputs.push(props);
      return createElement("input", {
        "data-testid": props.testId as string,
        defaultValue: props.chat.title,
        className: props.className as string,
      });
    },
  };
});

const AGENT = "0b5f0d8e-6c1e-4d6b-9a52-0d6f1c1d2e3f";
const id = (n: number) => `7a1e2b3c-4d5e-4f60-8a71-92b3c4d5e6${n.toString(16).padStart(2, "0")}`;
const agent = { color: "emerald" as const };
/** Local noon on 9 December 2026; chat n was active at (11 - n) o'clock, so lower n is newer. */
const NOW = new Date(2026, 11, 9, 12, 0).getTime();
const at = (hour: number) => new Date(2026, 11, 9, hour, 0).toISOString();

function chat(n: number, over: Partial<AgentChatSummary> = {}): AgentChatSummary {
  return {
    id: id(n),
    agentId: AGENT,
    title: `Chat ${n}`,
    titleSource: "user",
    emoji: "chat",
    pinnedAt: null,
    archived: false,
    lastActivityAt: at(11 - n),
    unread: false,
    running: false,
    openedByAgent: false,
    isFirstChat: false,
    ...over,
  };
}

/** A query client holding the agent's active list (one page). */
function seeded(chats: AgentChatSummary[]): QueryClient {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const page: AgentChatListResponse = { pinned: [], chats, nextCursor: null };
  qc.setQueryData(agentKeys.list(AGENT, false), { pages: [page], pageParams: [null] });
  return qc;
}

function renderRow(qc: QueryClient, row: AgentChatSummary, active = false): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <AgentChatRow row={row} agent={agent} active={active} now={NOW} />
    </QueryClientProvider>,
  );
}

/** The recorded menu of one row: its props, its items, and one item run by its id. */
function menuOf(chatId: string) {
  const props = h.menus.get(chatId);
  if (!props) throw new Error(`no menu for ${chatId}`);
  const items = props.items as AgentChatMenuItemDescriptor[];
  return {
    props,
    items,
    select(itemId: AgentChatMenuItemDescriptor["id"]) {
      const item = items.find((i) => i.id === itemId);
      if (!item) throw new Error(`no ${itemId} item`);
      item.onSelect();
    },
  };
}

/** The list's sections as the list draws them from the cache, as `key: ids`. */
function sectionsOf(qc: QueryClient): Record<string, string[]> {
  const { pinned, chats } = cachedActiveChats(qc, AGENT);
  return Object.fromEntries(
    agentChatSections(pinned, chats, NOW).map((s) => [s.key, s.chats.map((c) => c.id)]),
  );
}

const cachedRow = (qc: QueryClient, chatId: string) => {
  const { pinned, chats } = cachedActiveChats(qc, AGENT);
  return [...pinned, ...chats].find((c) => c.id === chatId);
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** The `PATCH /agent-chats/:id` the API accepts: the cached row with the patch applied. */
function patchAnswers(qc: QueryClient) {
  vi.mocked(api.patch).mockImplementation(async (path: string, init?: { body?: unknown }) => {
    const chatId = path.split("/").at(-1) ?? "";
    const body = (init?.body ?? {}) as Partial<{ archived: boolean; title: string; emoji: string }>;
    const row = cachedRow(qc, chatId) ?? chat(0, { id: chatId });
    return {
      ...row,
      ...(body.archived !== undefined ? { archived: body.archived } : {}),
      ...(body.title !== undefined ? { title: body.title, titleSource: "user" } : {}),
      ...(body.emoji !== undefined ? { emoji: body.emoji } : {}),
    } as never;
  });
}

/** The options button's opening tag. */
const buttonOf = (html: string) =>
  /<button\b[^>]*data-testid="agent-chat-row-menu-button"[^>]*>/.exec(html)?.[0] ?? "";

beforeEach(() => {
  h.surface.sheet = false;
  h.surface.desktop = true;
  h.links.length = 0;
  h.menus.clear();
  h.pickers.length = 0;
  h.titleInputs.length = 0;
});

afterEach(() => {
  vi.mocked(toast).mockReset();
  vi.mocked(toast.success).mockReset();
  vi.mocked(toast.error).mockReset();
  for (const fn of Object.values(api)) vi.mocked(fn).mockReset();
  h.router.replace.mockReset();
  h.router.push.mockReset();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// ---------------------------------------------------------------- the options button (§ 4.3)

describe("the row's options button", () => {
  it("every row has one, after the link, named Options for {title}", () => {
    const html = renderRow(seeded([chat(1)]), chat(1, { title: "Q1 launch plan" }));
    const button = buttonOf(html);
    expect(button).toContain('type="button"');
    expect(button).toContain('aria-label="Options for Q1 launch plan"');
    expect(html.indexOf('data-link="row"')).toBeLessThan(html.indexOf("agent-chat-row-menu-button"));
    expect(html.match(/agent-chat-row-menu-button/g)).toHaveLength(1);
  });

  it("a pending automatic title is named as the row shows it: Options for New chat", () => {
    const html = renderRow(seeded([chat(1)]), chat(1, { title: "", titleSource: "pending" }));
    expect(buttonOf(html)).toContain('aria-label="Options for New chat"');
  });

  it("from 1024 px it shows on row hover, row focus or an open menu; below 1024 always, 44 × 44", () => {
    const button = buttonOf(renderRow(seeded([chat(1)]), chat(1)));
    for (const rule of [
      "size-7",
      "lg:opacity-0",
      "lg:group-hover/row:opacity-100",
      "lg:group-focus-within/row:opacity-100",
      "lg:data-popup-open:opacity-100",
      "max-lg:size-11",
    ]) {
      expect(button).toContain(rule);
    }
    // Nothing hides it below 1024.
    expect(button).not.toMatch(/[\s"]opacity-0/);
  });

  it("a row whose menu is open keeps the hover surface; the open chat keeps its own", () => {
    const rowTag = (html: string) => /<div\b[^>]*data-testid="agent-chat-row"[^>]*>/.exec(html)?.[0] ?? "";
    expect(rowTag(renderRow(seeded([chat(1)]), chat(1)))).toContain(
      "has-[[data-popup-open]]:bg-sidebar-accent/60",
    );
    expect(rowTag(renderRow(seeded([chat(1)]), chat(1), true))).not.toContain("has-[[data-popup-open]]");
  });
});

// ---------------------------------------------------------------- the row menu (§ 4.4)

describe("the row menu", () => {
  it("is the chat menu's item set with agent-row- test ids, titled with the chat, no Agent settings", () => {
    renderRow(seeded([chat(1)]), chat(1, { title: "Q1 launch plan" }));
    const { props, items } = menuOf(id(1));
    expect(props.testId).toBe("agent-chat-row-menu");
    expect(props.prefix).toBe("agent-row");
    expect((props.chat as AgentChatSummary).title).toBe("Q1 launch plan");
    expect(items.map((i) => i.id)).toEqual(["archive", "pin", "rename", "emoji", "unread"]);
    expect(items.map((i) => i.label)).toEqual([
      "Archive",
      "Pin to top",
      "Rename",
      "Change icon",
      "Mark as unread",
    ]);
    expect(items.filter((i) => i.separatorBefore).map((i) => i.id)).toEqual(["pin"]);
  });

  it("follows the chat: Unpin from top, Mark as read, Unarchive (an archived search result)", () => {
    const row = chat(1, { pinnedAt: at(8), unread: true, archived: true });
    renderRow(seeded([row]), row);
    expect(menuOf(id(1)).items.map((i) => i.label)).toEqual([
      "Restore",
      "Unpin from top",
      "Rename",
      "Change icon",
      "Mark as read",
    ]);
  });

  it("starts closed and is controlled by the row (the button and the long press open the same menu)", () => {
    renderRow(seeded([chat(1)]), chat(1));
    expect(menuOf(id(1)).props.open).toBe(false);
    expect(typeof menuOf(id(1)).props.onOpenChange).toBe("function");
  });
});

// ---------------------------------------------------------------- long press (phones)

describe("long press on a phone", () => {
  const linkOf = (chatId: string) => {
    const link = h.links.find((l) => String(l.href).endsWith(chatId));
    if (!link) throw new Error("no link");
    return link as Record<string, ((e: unknown) => void) | undefined>;
  };
  const touch = { pointerType: "touch" };
  const click = () => ({ preventDefault: vi.fn(), stopPropagation: vi.fn() });

  it("a 500 ms touch hold opens the menu, and the click that follows does not navigate", () => {
    vi.useFakeTimers();
    h.surface.sheet = true;
    renderRow(seeded([chat(1)]), chat(1));
    const link = linkOf(id(1));

    // Released before 500 ms: an ordinary tap, which navigates.
    link.onPointerDown?.(touch);
    vi.advanceTimersByTime(499);
    link.onPointerUp?.(touch);
    const tap = click();
    link.onClickCapture?.(tap);
    expect(tap.preventDefault).not.toHaveBeenCalled();

    link.onPointerDown?.(touch);
    vi.advanceTimersByTime(500);
    const swallowed = click();
    link.onClickCapture?.(swallowed);
    expect(swallowed.preventDefault).toHaveBeenCalled();
    expect(swallowed.stopPropagation).toHaveBeenCalled();
    // Only that one click.
    const next = click();
    link.onClickCapture?.(next);
    expect(next.preventDefault).not.toHaveBeenCalled();
  });

  it("a mouse press never opens it; the phone's text callout is off on the row link", () => {
    vi.useFakeTimers();
    h.surface.sheet = true;
    const html = renderRow(seeded([chat(1)]), chat(1));
    const link = linkOf(id(1));
    link.onPointerDown?.({ pointerType: "mouse" });
    vi.advanceTimersByTime(800);
    const c = click();
    link.onClickCapture?.(c);
    expect(c.preventDefault).not.toHaveBeenCalled();
    expect(html).toContain("max-sm:[-webkit-touch-callout:none]");
  });

  it("from 640 px the row has no press handlers (the button opens the dropdown)", () => {
    renderRow(seeded([chat(1)]), chat(1));
    const link = linkOf(id(1));
    expect(link.onPointerDown).toBeUndefined();
    const context = click();
    link.onContextMenu?.(context);
    expect(context.preventDefault).toHaveBeenCalledOnce();
    expect(link.onClickCapture).toBeUndefined();
  });
});

// ---------------------------------------------------------------- the actions from the list

describe("the row menu's actions", () => {
  it("Pin moves the row to Pinned at once; a refused PATCH moves it back and toasts Couldn't pin the chat", async () => {
    const qc = seeded([chat(1), chat(2)]);
    const answer = deferred<never>();
    vi.mocked(api.patch).mockReturnValue(answer.promise);
    renderRow(qc, chat(2));
    menuOf(id(2)).select("pin");
    await vi.waitFor(() => expect(sectionsOf(qc)).toEqual({ pinned: [id(2)], today: [id(1)] }));
    expect(api.patch).toHaveBeenCalledWith(
      `/api/v1/agent-chats/${id(2)}`,
      expect.objectContaining({ body: { pinned: true } }),
    );

    answer.reject(new Error("refused"));
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toBe("Couldn't pin the chat");
    expect(sectionsOf(qc)).toEqual({ today: [id(1), id(2)] });
  });

  it("Unpin from top moves a pinned row back to its date group at once", async () => {
    const pinned = chat(2, { pinnedAt: at(8) });
    const qc = seeded([chat(1), pinned]);
    vi.mocked(api.patch).mockReturnValue(new Promise(() => {}));
    renderRow(qc, pinned);
    menuOf(id(2)).select("pin");
    await vi.waitFor(() => expect(sectionsOf(qc)).toEqual({ today: [id(1), id(2)] }));
    expect(api.patch).toHaveBeenCalledWith(
      `/api/v1/agent-chats/${id(2)}`,
      expect.objectContaining({ body: { pinned: false } }),
    );
  });

  it("Mark as unread on a read row marks its newest message unread and refreshes the list (the dot shows)", async () => {
    const qc = seeded([chat(1)]);
    qc.setQueryData(chatKeys.messages(id(1)), {
      messages: [
        { id: "m1", seq: 4 },
        { id: "m2", seq: 5 },
      ],
      lastSeq: 5,
    });
    vi.mocked(api.post).mockResolvedValue({ ok: true } as never);
    renderRow(qc, chat(1));
    menuOf(id(1)).select("unread");
    await vi.waitFor(() =>
      expect(api.post).toHaveBeenCalledWith(
        `/api/v1/conversations/${id(1)}/unread`,
        expect.objectContaining({ body: { messageId: "m2" } }),
      ),
    );
    await vi.waitFor(() => expect(qc.getQueryState(agentKeys.list(AGENT, false))?.isInvalidated).toBe(true));
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("Mark as read on an unread row moves the cursor to the end (the dot clears)", async () => {
    const row = chat(1, { unread: true });
    const qc = seeded([row]);
    qc.setQueryData(chatKeys.messages(id(1)), { messages: [{ id: "m2", seq: 5 }], lastSeq: 5 });
    vi.mocked(api.post).mockResolvedValue({ ok: true } as never);
    renderRow(qc, row);
    menuOf(id(1)).select("unread");
    await vi.waitFor(() =>
      expect(api.post).toHaveBeenCalledWith(
        `/api/v1/conversations/${id(1)}/read`,
        expect.objectContaining({ body: { seq: 5 } }),
      ),
    );
    await vi.waitFor(() => expect(qc.getQueryState(agentKeys.list(AGENT, false))?.isInvalidated).toBe(true));
  });

  it("a refused mark toasts Couldn't mark the chat", async () => {
    const qc = seeded([chat(1)]);
    qc.setQueryData(chatKeys.messages(id(1)), { messages: [{ id: "m2", seq: 5 }], lastSeq: 5 });
    vi.mocked(api.post).mockRejectedValue(new Error("refused"));
    renderRow(qc, chat(1));
    menuOf(id(1)).select("unread");
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toBe("Couldn't mark the chat");
  });

  it("Archive on the open chat (≥ 768): the row leaves, the newest other chat opens, Chat archived offers Undo", async () => {
    const qc = seeded([chat(1), chat(2), chat(3)]);
    patchAnswers(qc);
    renderRow(qc, chat(1), true);
    menuOf(id(1)).select("archive");
    await vi.waitFor(() => expect(h.router.replace).toHaveBeenCalledWith(`/agent/${AGENT}/c/${id(2)}`));
    expect(sectionsOf(qc)).toEqual({ today: [id(2), id(3)] });
    expect(toast).toHaveBeenCalledTimes(1);
    const [message, options] = vi.mocked(toast).mock.calls[0] ?? [];
    expect(message).toBe("Chat archived");
    const action = (options as { action: { label: string; onClick: () => Promise<void> } }).action;
    expect(action.label).toBe("Undo");

    // Undo while still where archiving went: the chat comes back and opens again, with no other toast.
    vi.stubGlobal("window", { location: { pathname: `/agent/${AGENT}/c/${id(2)}` } });
    await action.onClick();
    expect(api.patch).toHaveBeenLastCalledWith(
      `/api/v1/agent-chats/${id(1)}`,
      expect.objectContaining({ body: { archived: false } }),
    );
    expect(h.router.replace).toHaveBeenLastCalledWith(`/agent/${AGENT}/c/${id(1)}`);
    expect(cachedRow(qc, id(1))?.archived).toBe(false);
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("Undo after the person moved on restores the chat without pulling them back", async () => {
    const qc = seeded([chat(1), chat(2)]);
    patchAnswers(qc);
    renderRow(qc, chat(1), true);
    menuOf(id(1)).select("archive");
    await vi.waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    const options = vi.mocked(toast).mock.calls[0]?.[1] as unknown as {
      action: { onClick: () => Promise<void> };
    };
    vi.stubGlobal("window", { location: { pathname: `/agent/${AGENT}/new` } });
    await options.action.onClick();
    expect(cachedRow(qc, id(1))?.archived).toBe(false);
    expect(h.router.replace).toHaveBeenCalledTimes(1);
  });

  it("Archive on the open chat (< 768) goes back to the list", async () => {
    h.surface.desktop = false;
    const qc = seeded([chat(1), chat(2)]);
    patchAnswers(qc);
    renderRow(qc, chat(1), true);
    menuOf(id(1)).select("archive");
    await vi.waitFor(() => expect(h.router.replace).toHaveBeenCalledWith(`/agent/${AGENT}`));
  });

  it("Archive on the only chat (≥ 768) opens New chat", async () => {
    const qc = seeded([chat(1)]);
    patchAnswers(qc);
    renderRow(qc, chat(1), true);
    menuOf(id(1)).select("archive");
    await vi.waitFor(() => expect(h.router.replace).toHaveBeenCalledWith(`/agent/${AGENT}/new`));
  });

  it("Archive on a row that is not open hides the row and leaves the person where they are", async () => {
    const qc = seeded([chat(1), chat(2)]);
    patchAnswers(qc);
    renderRow(qc, chat(2), false);
    menuOf(id(2)).select("archive");
    await vi.waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(sectionsOf(qc)).toEqual({ today: [id(1)] });
    expect(h.router.replace).not.toHaveBeenCalled();
    expect(h.router.push).not.toHaveBeenCalled();
  });

  it("a refused archive keeps the row and the person, and toasts Couldn't archive the chat", async () => {
    const qc = seeded([chat(1), chat(2)]);
    vi.mocked(api.patch).mockRejectedValue(new Error("refused"));
    renderRow(qc, chat(1), true);
    menuOf(id(1)).select("archive");
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toBe("Couldn't archive the chat");
    expect(sectionsOf(qc)).toEqual({ today: [id(1), id(2)] });
    expect(h.router.replace).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
  });

  it("archiving and restoring refresh the inbox: what waited in the chat goes and comes with it (ADR-0156)", async () => {
    const qc = seeded([chat(1), chat(2)]);
    patchAnswers(qc);
    qc.setQueryData(inboxKeys.all, { items: [], total: 1, byConversation: { [id(2)]: 1 } });
    renderRow(qc, chat(2), false);
    menuOf(id(2)).select("archive");
    await vi.waitFor(() => expect(qc.getQueryState(inboxKeys.all)?.isInvalidated).toBe(true));
  });

  it("Restore (an archived search result) restores the chat and toasts Chat restored", async () => {
    const row = chat(1, { archived: true });
    const qc = seeded([row]);
    patchAnswers(qc);
    renderRow(qc, row);
    menuOf(id(1)).select("archive");
    await vi.waitFor(() => expect(toast.success).toHaveBeenCalledWith("Chat restored"));
    expect(h.router.replace).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------- the emoji from the row (D-04, § 6)

describe("Change icon from the row", () => {
  const pickerOf = () => {
    const props = h.pickers.at(-1);
    if (!props) throw new Error("no picker");
    return props as Record<string, unknown> & { onPick: (key: string) => void };
  };

  it("the picker is anchored to the row's emoji, has no trigger of its own and starts closed", () => {
    const row = chat(1, { emoji: "target" });
    renderRow(seeded([row]), row);
    const picker = pickerOf();
    expect(picker.value).toBe("target");
    expect(picker.open).toBe(false);
    expect(picker.trigger).toBeUndefined();
    expect(picker.anchor).toEqual(expect.objectContaining({ current: null }));
    // Focus returns to the row's options button when the picker closes.
    expect(picker.finalFocus).toEqual(expect.objectContaining({ current: null }));
  });

  it("a pick updates the row at once; a refusal restores the old emoji and toasts Couldn't change the icon", async () => {
    const row = chat(1, { emoji: "target" });
    const qc = seeded([row, chat(2)]);
    const answer = deferred<never>();
    vi.mocked(api.patch).mockReturnValue(answer.promise);
    renderRow(qc, row);
    pickerOf().onPick("rocket");
    await vi.waitFor(() => expect(cachedRow(qc, id(1))?.emoji).toBe("rocket"));
    expect(api.patch).toHaveBeenCalledWith(
      `/api/v1/agent-chats/${id(1)}`,
      expect.objectContaining({ body: { emoji: "rocket" } }),
    );
    answer.reject(new Error("refused"));
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toBe("Couldn't change the icon");
    expect(cachedRow(qc, id(1))?.emoji).toBe("target");
  });
});

// ---------------------------------------------------------------- rename in place (D-04, § 4.3)

describe("Rename in the row", () => {
  function renderRename(qc: QueryClient, row: AgentChatSummary): string {
    return renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <AgentChatRowRename row={row} onDone={() => {}} emojiRef={{ current: null }} />
      </QueryClientProvider>,
    );
  }
  const inputOf = () => {
    const props = h.titleInputs.at(-1);
    if (!props) throw new Error("no title field");
    return props as Record<string, unknown> & {
      chat: { id: string; title: string };
      onSave: (title: string) => Promise<unknown>;
    };
  };

  it("the row keeps its emoji and shows the title field (agent-chat-row-title-input) with the title", () => {
    const row = chat(1, { title: "Q1 launch plan", emoji: "target" });
    const html = renderRename(seeded([row]), row);
    expect(html).toContain('data-testid="agent-chat-row-title-input"');
    expect(html).toContain('data-chat-icon="target"');
    expect(html.indexOf('data-chat-icon="target"')).toBeLessThan(html.indexOf("agent-chat-row-title-input"));
    expect(html).not.toContain('data-link="row"');
    expect(inputOf().chat).toEqual({ id: id(1), title: "Q1 launch plan" });
  });

  it("a pending automatic title edits from an empty field, never from the New chat placeholder", () => {
    const row = chat(1, { title: "", titleSource: "pending" });
    renderRename(seeded([row]), row);
    expect(inputOf().chat.title).toBe("");
  });

  it("Enter or blur saves the owner's title: the row shows it at once, as a user title", async () => {
    const row = chat(1, { titleSource: "auto" });
    const qc = seeded([row]);
    vi.mocked(api.patch).mockReturnValue(new Promise(() => {}));
    renderRename(qc, row);
    void inputOf().onSave("Supplier contract");
    await vi.waitFor(() => expect(cachedRow(qc, id(1))?.title).toBe("Supplier contract"));
    expect(cachedRow(qc, id(1))?.titleSource).toBe("user");
    expect(api.patch).toHaveBeenCalledWith(
      `/api/v1/agent-chats/${id(1)}`,
      expect.objectContaining({ body: { title: "Supplier contract" } }),
    );
  });

  it("a refused rename restores the title and toasts Couldn't rename the chat", async () => {
    const row = chat(1, { title: "Q1 launch plan", titleSource: "auto" });
    const qc = seeded([row]);
    vi.mocked(api.patch).mockRejectedValue(new Error("refused"));
    renderRename(qc, row);
    await commitChatTitle(qc, id(1), "Supplier contract", inputOf().onSave);
    expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toBe("Couldn't rename the chat");
    expect(cachedRow(qc, id(1))).toEqual(
      expect.objectContaining({ title: "Q1 launch plan", titleSource: "auto" }),
    );
  });
});
