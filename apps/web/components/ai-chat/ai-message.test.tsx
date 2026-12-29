import type { Attachment, Message } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { agentKeys } from "@/lib/agent-queries";
import { chatKeys } from "@/lib/chat-queries";
import { queryKeys } from "@/lib/queries";
import { AiMessage } from "./ai-message";

/**
 * ADR-0141: an agent persona's files in an AI chat. Before, `PersonaTurn` showed only the text, so a file the agent
 * attached to its reply never appeared there. Now every file shows: an image as a tile (the lightbox), every other
 * file as the chat card whose body opens the shared viewer, with its ⋯ menu and Download.
 */

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/ai",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/components/files/file-action-menu", () => ({
  FileActionMenu: ({ trigger }: { trigger?: ReactElement }) => trigger ?? null,
  FileActionContextMenu: ({ children }: { children: ReactNode }) => children,
}));

const CONV = "00000000-0000-4000-8000-000000000002";
const NOVA = "00000000-0000-4000-8000-0000000000b1";
const MSG = "00000000-0000-4000-8000-0000000000f1";

const file = (n: number, filename: string, contentType: string, image = false): Attachment => {
  const id = `00000000-0000-4000-8000-00000000010${n}`;
  return {
    id,
    conversationId: CONV,
    messageId: MSG,
    filename,
    contentType,
    size: 2048,
    status: "ready",
    isImage: image,
    width: image ? 640 : null,
    height: image ? 480 : null,
    previewUrl: image ? `/api/v1/attachments/${id}/preview` : null,
    largeUrl: null,
    downloadUrl: `/api/v1/attachments/${id}/download`,
    createdAt: "2026-12-28T00:00:00.000Z",
  };
};

const persona = (attachments: Attachment[]): Message =>
  ({
    id: MSG,
    conversationId: CONV,
    seq: 3,
    authorKind: "agent",
    authorId: NOVA,
    author: { kind: "agent", id: NOVA, displayName: "Nova", avatarUrl: null },
    body: "Here are the report, its data and the chart.",
    mentions: [],
    status: "sent",
    threadRootId: null,
    replyCount: 0,
    lastReplyAt: null,
    createdAt: "2026-12-28T00:00:00.000Z",
    editedAt: null,
    deletedAt: null,
    attachments,
  }) as unknown as Message;

function render(node: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(queryKeys.members, { members: [] });
  qc.setQueryData(chatKeys.agents, { agents: [] });
  qc.setQueryData(agentKeys.personal, { bots: [], cap: 3, canCreate: true });
  return renderToStaticMarkup(<QueryClientProvider client={qc}>{node}</QueryClientProvider>);
}

const count = (html: string, testId: string) => html.split(`data-testid="${testId}"`).length - 1;

describe("an agent persona's files in an AI chat (ADR-0141)", () => {
  it("several files show under its text: a card per file with Open, ⋯ and Download, the image as a tile", () => {
    const message = persona([
      file(1, "report.pdf", "application/pdf"),
      file(2, "data.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
      file(3, "chart.png", "image/png", true),
    ]);
    const html = render(<AiMessage message={message} text={message.body} />);
    expect(html).toContain('data-role="persona"');
    expect(count(html, "file-card")).toBe(2);
    expect(count(html, "file-open")).toBe(2);
    expect(count(html, "file-card-menu")).toBe(2);
    expect(count(html, "file-download")).toBe(2);
    expect(html).toContain('aria-label="Open report.pdf"');
    expect(html).toContain('aria-label="Download data.xlsx"');
    expect(count(html, "attachment-tile")).toBe(1);
    expect(html).toContain('aria-label="Open chart.png"');
    // The text comes first, then the files.
    expect(html.indexOf("Here are the report")).toBeLessThan(
      html.indexOf('data-testid="message-attachments"'),
    );
  });

  it("a persona message without files renders no file row", () => {
    const message = persona([]);
    const html = render(<AiMessage message={message} text={message.body} />);
    expect(html).not.toContain('data-testid="message-attachments"');
  });
});
