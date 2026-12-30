import type { Attachment, Message, PersonalAgentsResponse } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { MessageList } from "@/components/chat/message-list";
import { agentKeys } from "@/lib/agent-queries";
import { chatKeys } from "@/lib/chat-queries";
import { FILE_REASONS, fileActions } from "@/lib/file-actions";
import { queryKeys } from "@/lib/queries";
import { cardFileItem, cardHostContext, FileCard } from "./file-card";

/**
 * The chat file card (07.17.1.1 WR-06; 07.25-31, D-05, D-21, D-42; UI-SPEC § 9.4, § 10.1, § 11.3). Static markup in
 * node: the card with a chat host has the Open button, the ⋯ menu and the unchanged Download link in that order; the
 * menu offers Save to Docs and refuses the change actions with "Part of a message."; a bot's file is the same card;
 * a question shows the file it is about above its text. The menu itself is plan 22's (mocked here to its trigger); real
 * focus, the dialog and the search are the e2e's (`file-viewers.spec`).
 */

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/chat",
  useSearchParams: () => new URLSearchParams(),
}));
// The one file menu renders only its ⋯ trigger here (its items are plan 22's tests).
vi.mock("@/components/files/file-action-menu", () => ({
  FileActionMenu: ({ trigger }: { trigger?: ReactElement }) => trigger ?? null,
  FileActionContextMenu: ({ children }: { children: ReactNode }) => children,
}));

const CONV = "00000000-0000-4000-8000-000000000002";
const NOVA = "00000000-0000-4000-8000-0000000000b1";
const SAM = "00000000-0000-4000-8000-0000000000a2";
const M1 = "00000000-0000-4000-8000-0000000000f1";
const M2 = "00000000-0000-4000-8000-0000000000f2";

const README: Attachment = {
  id: "00000000-0000-4000-8000-000000000001",
  conversationId: CONV,
  messageId: null,
  filename: "README.md",
  contentType: "text/markdown",
  size: 1536,
  status: "ready",
  isImage: false,
  width: null,
  height: null,
  previewUrl: null,
  largeUrl: null,
  downloadUrl: "/api/v1/attachments/00000000-0000-4000-8000-000000000001/download",
  createdAt: "2026-11-11T00:00:00.000Z",
};

const PERSONAL: PersonalAgentsResponse = {
  bots: [
    {
      id: NOVA,
      name: "Nova",
      avatarUrl: null,
      color: "rose",
      status: "ready",
      dmId: CONV,
      unreadChats: 0,
    },
  ],
  cap: 3,
  canCreate: true,
} as unknown as PersonalAgentsResponse;

function render(node: ReactNode, seed?: (qc: QueryClient) => void) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(queryKeys.members, { members: [] });
  qc.setQueryData(chatKeys.agents, { agents: [] });
  seed?.(qc);
  return renderToStaticMarkup(<QueryClientProvider client={qc}>{node}</QueryClientProvider>);
}

const tag = (html: string, testId: string) =>
  new RegExp(`<(a|button|div)\\b[^>]*data-testid="${testId}"[^>]*>`).exec(html)?.[0] ?? "";
const classesOf = (tagHtml: string) => tagHtml.match(/class="([^"]+)"/)?.[1]?.split(" ") ?? [];
const viewer = { conversationId: CONV, canPost: true };

describe("FileCard (07.17.1.1 review WR-06)", () => {
  it("the download control is a 44 px touch target on phones and tablets and 32 px from lg up", () => {
    const html = render(<FileCard attachment={README} />);
    const link = tag(html, "file-download");
    expect(link).toContain('aria-label="Download README.md"');
    const classes = classesOf(link);
    expect(classes).toContain("size-8");
    expect(classes).toContain("max-lg:size-11");
  });
});

describe("FileCard in a chat that hosts the viewer (07.25-31, D-42, UI-SPEC § 10.1)", () => {
  it("the card body opens the viewer, Download stays a separate button", () => {
    const html = render(<FileCard attachment={README} viewer={viewer} />);
    const open = tag(html, "file-open");
    expect(open).toMatch(/^<button\b/);
    expect(open).toContain('aria-label="Open README.md"');
    expect(open).toContain('type="button"');
    // At large print the row can wrap before the two controls squeeze Open to a sliver.
    expect(tag(html, "file-card")).toContain("flex-wrap");
    expect(html).toContain("flex-[1_1_10rem]");
    // A phone with enlarged text can have less space than the decorative icon.
    expect(tag(html, "file-card")).toContain("@container/file-card");
    expect(html).toContain("@max-[10rem]/file-card:hidden");
    expect(open).toContain("scroll-my-1");
    const menu = tag(html, "file-card-menu");
    expect(menu).toMatch(/^<button\b/);
    expect(menu).toContain('aria-label="Actions for README.md"');
    // Open, then the menu, then Download, in that order.
    const at = (id: string) => html.indexOf(`data-testid="${id}"`);
    expect(at("file-open")).toBeGreaterThan(-1);
    expect(at("file-card-menu")).toBeGreaterThan(at("file-open"));
    expect(at("file-download")).toBeGreaterThan(at("file-card-menu"));
    // Download is exactly today's link (same href, name and look).
    expect(tag(html, "file-download")).toBe(tag(render(<FileCard attachment={README} />), "file-download"));
    // The name keeps its paragraph (full name in its title) and the card its id.
    expect(html).toContain('title="README.md"');
    expect(html).toContain(`data-attachment-id="${README.id}"`);
  });

  it("brings its own width, so a bubble with nothing but the file is as wide as the card", () => {
    const html = render(<FileCard attachment={README} viewer={viewer} />);
    // A size container adds nothing to the width of a bubble that fits its content, and neither does a percentage:
    // with `w-full` the card was 20 px wide and 270 px tall. The wrapper of the right-click menu needs it too.
    const card = classesOf(tag(html, "file-card"));
    const wrapper = classesOf(html.match(/^<div\b[^>]*>/)?.[0] ?? "");
    for (const classes of [card, wrapper]) {
      expect(classes).toContain("w-[22rem]");
      expect(classes).toContain("max-w-full");
      expect(classes).not.toContain("w-full");
    }
  });

  it("without a chat host the card is today's: no Open, no menu", () => {
    const html = render(<FileCard attachment={README} />);
    expect(html).not.toContain('data-testid="file-open"');
    expect(html).not.toContain('data-testid="file-card-menu"');
    expect(html).toContain('data-testid="file-card"');
  });

  it("the menu trigger is 32 px from lg up and a 44 px touch target on phones and tablets", () => {
    const classes = classesOf(
      tag(render(<FileCard attachment={README} viewer={viewer} />), "file-card-menu"),
    );
    expect(classes).toContain("size-8");
    expect(classes).toContain("max-lg:size-11");
  });

  it("the card menu offers Save to Docs", () => {
    const actions = fileActions(
      cardFileItem(README),
      cardHostContext({ conversationId: CONV, canPost: true }),
    );
    expect(actions.find((a) => a.id === "save")).toEqual({ id: "save", enabled: true });
    for (const id of ["rename", "move", "delete"] as const) {
      expect(actions.find((a) => a.id === id)).toEqual({
        id,
        enabled: false,
        reason: FILE_REASONS.partOfMessage,
      });
    }
    expect(FILE_REASONS.partOfMessage).toBe("Part of a message.");
    // Download and Open are always there; Ask needs one of the viewer's own agents.
    expect(actions.find((a) => a.id === "download")).toEqual({ id: "download", enabled: true });
    expect(actions.find((a) => a.id === "open")).toEqual({ id: "open", enabled: true });
    expect(actions.find((a) => a.id === "ask")?.enabled).toBe(false);
  });

  it("the chat is the Ask target when the viewer can post there and the file is in their agent's chat (D-41)", () => {
    const agent = { id: NOVA, name: "Nova", personal: true, enabled: true };
    const item = cardFileItem(README, agent);
    expect(item.locator).toEqual({ root: "attachment", agentId: NOVA, ref: README.id });
    const ctx = cardHostContext(viewer, { title: "Nova" });
    expect(ctx.openedFrom).toEqual({ conversationId: CONV, title: "Nova", canPost: true });
    expect(fileActions(item, ctx).find((a) => a.id === "ask")).toEqual({ id: "ask", enabled: true });
    // Unknown live facts never disable an act; a full quota or no personal agent do.
    expect(cardHostContext(viewer)).toMatchObject({
      hasPersonalAgent: true,
      savedFull: false,
      memoryOn: true,
    });
    expect(
      fileActions(item, cardHostContext(viewer, { savedFull: true })).find((a) => a.id === "save"),
    ).toEqual({ id: "save", enabled: false, reason: FILE_REASONS.saveFull });
  });
});

function message(over: Partial<Message> = {}): Message {
  return {
    id: M1,
    organizationId: "00000000-0000-4000-8000-0000000000e9",
    conversationId: CONV,
    seq: 1,
    authorKind: "user",
    authorId: SAM,
    author: { kind: "user", id: SAM, displayName: "Sam", avatarUrl: null },
    body: "Here it is.",
    mentions: [],
    status: "sent",
    threadId: null,
    replyCount: 0,
    lastReplyAt: null,
    clientKind: null,
    createdAt: "2026-12-09T08:00:00.000Z",
    editedAt: null,
    ...over,
  } as Message;
}

const list = (messages: Message[]) =>
  render(
    <MessageList
      messages={messages}
      pending={[]}
      me={{ id: SAM, name: "Sam" }}
      typers={[]}
      onRetry={() => {}}
    />,
    (qc) => qc.setQueryData(agentKeys.personal, PERSONAL),
  );

/** The card's markup, from its opening tag to the Download link's end. */
const card = (html: string) =>
  /<div data-testid="file-card"[\s\S]*?data-testid="file-download"[\s\S]*?<\/a>/.exec(html)?.[0];

describe("the message list (07.25-31, D-05, D-19)", () => {
  it("a bot's attachment is the same card", () => {
    const attachment = { ...README, messageId: M1 };
    const fromSam = card(list([message({ attachments: [attachment] })]));
    const fromNova = card(
      list([
        message({
          authorKind: "agent",
          authorId: NOVA,
          author: { kind: "agent", id: NOVA, displayName: "Nova", avatarUrl: null },
          attachments: [attachment],
        }),
      ]),
    );
    expect(fromSam).toBeDefined();
    expect(fromSam).toContain('data-testid="file-open"');
    // React's generated ids differ per render; everything else is the same markup.
    const plain = (html: string | undefined) => html?.replace(/_R_[^"\s-]+_/g, "ID");
    expect(plain(fromNova)).toBe(plain(fromSam));
  });

  it("a question shows the file it is about above its text, as this reader may see it (§ 9.4)", () => {
    const readable = list([
      message({
        body: "What does clause 4 say?",
        fileRef: {
          readable: true,
          root: "attachment",
          name: "contract.pdf",
          ref: { root: "attachment", attachmentId: README.id },
          agentId: NOVA,
        },
      }),
    ]);
    const chip = readable.indexOf('data-testid="file-ref-chip"');
    expect(chip).toBeGreaterThan(-1);
    expect(readable.indexOf("What does clause 4 say?")).toBeGreaterThan(chip);
    expect(readable).toContain('aria-label="Open contract.pdf, the file this question is about"');

    const hidden = list([message({ id: M2, body: "And clause 5?", fileRef: { readable: false } })]);
    expect(hidden).toContain("About a file you can&#x27;t open");
    expect(hidden).not.toContain("contract.pdf");
    expect(hidden.indexOf("And clause 5?")).toBeGreaterThan(hidden.indexOf('data-testid="file-ref-chip"'));
  });

  it("a deleted question shows no chip", () => {
    const html = list([
      message({
        deletedAt: "2026-12-09T09:00:00.000Z",
        fileRef: { readable: false },
      }),
    ]);
    expect(html).not.toContain('data-testid="file-ref-chip"');
  });
});
