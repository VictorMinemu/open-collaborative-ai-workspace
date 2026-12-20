import { Message, type MessageResearch } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { MessageCard } from "@/components/chat/message-card";
import { MessageList } from "@/components/chat/message-list";
import { permalinkPath } from "@/lib/permalink";
import { useResearchCitations } from "./use-research-citations";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/chat",
  useSearchParams: () => new URLSearchParams(),
}));

const id = (n: number) => `01a11635-d6e7-7c87-9f17-b6b1dc0489${String(n).padStart(2, "0")}`;
const research: MessageResearch = {
  taskId: id(1),
  depth: "standard",
  partial: { reason: "searches" },
  counts: { verified: 1, supported: 0, inferred: 0, unresolved: 1 },
  removedLinks: 1,
  sources: [{ n: 1, title: "Official deadline", host: "example.org", url: "https://example.org/calendar" }],
};
const message = Message.parse({
  id: id(2),
  organizationId: id(3),
  conversationId: id(4),
  seq: 42,
  authorKind: "agent",
  authorId: id(5),
  author: { kind: "agent", id: id(5), displayName: "Nova", avatarUrl: null },
  body: "## Summary\n\nSee [1].\n\n## Findings\n\n- Verified: “April” [1] (unverified quote)\n\n## Contradictions\n\nNone.\n\n## Unresolved\n\n- Unresolved: Where? [99]\n\n## Sources\n\n1. [Old plain source](https://example.org/calendar)",
  mentions: [],
  status: "sent",
  threadId: id(6),
  replyCount: 0,
  lastReplyAt: null,
  clientKind: null,
  createdAt: "2026-12-13T12:00:00.000Z",
  editedAt: null,
  research,
});
const saved = (item: Message) =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <MessageCard message={item} />
    </QueryClientProvider>,
  );

it("replaces the server source list with one scoped, focusable list and keeps the report in shared chat Markdown", () => {
  const html = saved(message);
  expect(html).toContain('data-testid="research-report-header"');
  expect(html).toContain("Standard · 1 source · 1 verified · 1 unresolved");
  expect(html).toContain("Partial report: the search limit ran out");
  expect(html).toContain('data-variant="chat"');
  expect(html).toContain('data-level="verified"');
  expect(html).toContain('data-level="unresolved"');
  expect(html).toContain('data-testid="research-unverified"');
  expect(html.match(/data-testid="research-cite"/g)).toHaveLength(2);
  expect(html).toContain("[99]");
  expect(html).toContain(`id="research-${message.id}-src-1"`);
  expect(html.match(/href="https:\/\/example.org\/calendar"/g)).toHaveLength(1);
  expect(html).not.toContain("Old plain source");
  expect(html).toContain("link written by Nova was removed");
});

const live = (item: Message) =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <MessageList
        messages={[item]}
        pending={[]}
        me={{ id: id(9), name: "Ana" }}
        typers={[]}
        onRetry={() => {}}
        showTombstones
        linkFor={(m) => permalinkPath({ id: m.conversationId, kind: "channel" }, m.id, m.threadId)}
      />
    </QueryClientProvider>,
  );

it("keeps a report readable without a file card after an attachment failure", () => {
  const html = live(message);
  expect(html).toMatch(/<section[^>]*data-research-report="[^"]+"[^>]*tabindex="-1"/iu);
  expect(html).toContain('data-testid="research-report-header"');
  expect(html).toContain('data-testid="research-partial"');
  expect(html).toContain('data-testid="research-cite"');
  expect(html).toContain('data-testid="research-source"');
  expect(html).not.toContain('data-testid="file-card"');
});

it("preserves the original report attachment and viewer beneath the rendered sources", () => {
  const html = live(
    Message.parse({
      ...message,
      attachments: [
        {
          id: id(7),
          conversationId: message.conversationId,
          messageId: message.id,
          filename: "research-deadline.md",
          contentType: "text/markdown",
          size: 1024,
          status: "ready",
          isImage: false,
          width: null,
          height: null,
          previewUrl: null,
          largeUrl: null,
          downloadUrl: "/api/v1/attachments/report",
          createdAt: message.createdAt,
        },
      ],
    }),
  );
  expect(html).toContain('data-testid="file-card"');
  expect(html).toContain("research-deadline.md");
  expect(html).toMatch(/data-testid="research-source".*data-testid="file-card"/s);
});

it.each([saved, live])("leaves messages without research metadata in ordinary Markdown", (render) => {
  const html = render({ ...message, research: undefined });
  expect(html).toContain("Old plain source");
  expect(html).not.toContain('data-testid="research-');
});

it.each([saved, live])("never renders a deleted report or its sources", (render) => {
  const html = render({ ...message, deletedAt: message.createdAt });
  expect(html).toContain("This message was deleted.");
  expect(html).not.toContain("Official deadline");
  expect(html).not.toContain("example.org");
});

it("builds View report from the live conversation's permalink including the thread", () => {
  const card = Message.parse({
    ...message,
    id: id(8),
    body: "Research complete",
    research: undefined,
    card: {
      kind: "task",
      platformOwned: true,
      title: "Find the deadline",
      fields: [],
      status: "succeeded",
      actions: [],
      version: 3,
      decision: null,
      updatedAt: message.createdAt,
      viewerCan: [],
      task: {
        taskId: research.taskId,
        kind: "research",
        status: "done",
        outcome: null,
        turnsUsed: 2,
        maxTurns: 8,
        startedAt: message.createdAt,
        deadlineAt: message.createdAt,
        finishedAt: message.createdAt,
        requesterId: id(9),
        requesterName: "Ana",
        waiting: null,
      },
      research: {
        phase: "done",
        question: "When is the deadline?",
        depth: "standard",
        askedBy: { id: id(9), name: "Ana" },
        plan: [],
        budgets: {
          turns: { used: 2, limit: 8 },
          searches: { used: 2, limit: 6 },
          reads: { used: 3, limit: 12 },
          minutes: { used: 1, limit: 3 },
        },
        reportMessageId: message.id,
        counts: { sources: 1, unresolved: 1 },
      },
    },
  });
  expect(live(card)).toContain(
    `href="/chat/${message.conversationId}?thread=${message.threadId}&amp;m=${message.id}"`,
  );
});

it("clamps the rendered body and never hides the report header or partial warning", () => {
  const html = saved(message);
  expect(html).toMatch(
    /research-report-header.*research-partial.*max-h-\[40rem\].*research-cite.*research-source/s,
  );
});

afterEach(() => vi.unstubAllGlobals());

it.each([false, true])(
  "expands before scrolling and focusing the source in this copy of the report (reduce motion %s)",
  (reduced) => {
    const source = { scrollIntoView: vi.fn(), focus: vi.fn(), animate: vi.fn() };
    const querySelector = vi.fn(() => source);
    const report = { current: { querySelector } as unknown as HTMLDivElement };
    const expand = vi.fn();
    let onCite: ((n: number) => void) | undefined;
    function Probe() {
      onCite = useResearchCitations(message.id, research.sources, report, expand).onCite;
      return null;
    }
    renderToStaticMarkup(<Probe />);
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("window", { matchMedia: () => ({ matches: reduced }) });
    vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => frames.push(fn));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    onCite?.(1);
    expect(expand).toHaveBeenCalledWith(true);
    expect(querySelector).not.toHaveBeenCalled();
    frames[0]?.(0);
    expect(querySelector).toHaveBeenCalledWith(`#research-${message.id}-src-1`);
    expect(source.scrollIntoView).toHaveBeenCalledWith({
      block: "center",
      behavior: reduced ? "instant" : "smooth",
    });
    expect(source.focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(source.scrollIntoView).toHaveBeenCalledBefore(source.focus);
    if (reduced) expect(source.animate).not.toHaveBeenCalled();
    else
      expect(source.animate).toHaveBeenCalledWith(
        [{ backgroundColor: "var(--brand-soft)" }, { backgroundColor: "transparent" }],
        expect.objectContaining({ duration: 1500 }),
      );
  },
);

it("uses the host for an empty source title in the citation and in the list", () => {
  const html = saved({
    ...message,
    research: { ...research, sources: research.sources.map((source) => ({ ...source, title: "" })) },
  });
  expect(html).toContain('aria-label="Source 1: example.org"');
  expect(html).not.toContain("Official deadline");
});

it("keeps a literal Sources heading inside a code sample when there is no trailing list", () => {
  const html = saved({ ...message, body: "## Findings\n\n~~~md\n## Sources\n~~~\n\nKeep the example [1]." });
  expect(html).toContain("Keep the example");
  expect(html).toContain('data-testid="research-cite"');
});
