import type { ApprovalSummary, InboxItem, InboxList } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { inboxKeys } from "@/lib/inbox-queries";
import { ApprovalsPage } from "./approvals-page";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/agent/approvals",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});

/**
 * The Approvals page's states (07.24 D-01, D-02; UI-SPEC § 3.5): loading, empty, error, the list in the order the server
 * sends, the Open-only item and the cap line. Rendered to static markup from a seeded query cache, as the web project's
 * component tests do.
 */

const NOW = new Date("2026-12-10T12:00:00.000Z").getTime();
const AGENT = "0b5f0d8e-6c1e-4d6b-9a52-0d6f1c1d2e3f";
const id = (n: number) => `7a1e2b3c-4d5e-4f60-8a71-${n.toString(16).padStart(12, "0")}`;
const HASH = "a".repeat(64);
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();

function approval(n: number, over: Partial<ApprovalSummary> = {}): ApprovalSummary {
  return {
    id: id(n),
    kind: "memory.write",
    mode: "server_apply",
    status: "pending",
    actionHash: HASH,
    requestedBy: { agentId: AGENT, userId: id(900), displayName: "Nova" },
    createdAt: at(-5),
    expiresAt: at(60 * 24 * 7),
    decidedAt: null,
    decidedBy: null,
    decisionNote: null,
    resultCode: null,
    viewerCan: ["decide"],
    headline: {
      title: `Append to clients/acme-${n}.md`,
      context: "You & Nova · Private",
      requester: "Nova for Sam Lee",
      tags: [],
      agent: { id: AGENT, displayName: "Nova" },
    },
    ...over,
  };
}

const item = (
  n: number,
  decision: "inline" | "open" = "inline",
  over: Partial<ApprovalSummary> = {},
): InboxItem => ({
  type: "approval",
  approval: approval(n, over),
  decision,
  pointer: null,
});

type Seed = { data: InboxList } | { error: true } | { pending: true };

function render(seed: Seed): string {
  // `retryOnMount: false`: a seeded error stays an error on this first render instead of reading as a new load.
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  if ("data" in seed) qc.setQueryData(inboxKeys.all, seed.data);
  if ("error" in seed) {
    qc.getQueryCache()
      .build(qc, { queryKey: inboxKeys.all })
      .setState({ status: "error", error: new Error("boom"), fetchStatus: "idle", data: undefined });
  }
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <ApprovalsPage backHref={null} />
    </QueryClientProvider>,
  );
}

const itemIdsOf = (html: string) =>
  [...html.matchAll(/data-testid="approval-item" data-id="([^"]+)"/g)].map((m) => m[1]);
/** The h1's markup. */
const h1Of = (html: string) => html.slice(html.indexOf("<h1"), html.indexOf("</h1>"));

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterAll(() => {
  vi.useRealTimers();
});

describe("ApprovalsPage (UI-SPEC § 3.5)", () => {
  it("loading shows 3 skeleton cards with approvals-loading", () => {
    const out = render({ pending: true });
    expect(out).toContain('data-testid="approvals-loading"');
    expect(out).toContain('aria-busy="true"');
    expect(out.match(/data-skeleton=""/g)).toHaveLength(3);
    expect(out).toContain('data-testid="agent-page"');
    expect(out).toContain('data-page="approvals"');
    expect(h1Of(out)).toContain("Approvals");
    expect(h1Of(out)).not.toContain("waiting for you");
    expect(out).not.toContain('data-testid="unread-badge"');
  });

  it("empty shows approvals-empty copy", () => {
    const out = render({ data: { items: [], total: 0, byConversation: {} } });
    expect(out).toContain('data-testid="approvals-empty"');
    expect(out).toContain("Nothing waits for you");
    expect(out).toContain("When an agent needs your approval or asks you something, it shows up here.");
    expect(out).not.toContain("<button");
    expect(out).not.toContain("approvals-list");
  });

  it("error shows Try again", () => {
    const out = render({ error: true });
    expect(out).toContain('data-testid="approvals-error"');
    expect(out).toContain("Couldn&#x27;t load your approvals.");
    expect(out).toMatch(/<button[^>]*>.*Try again<\/button>/);
    expect(out).not.toContain("approvals-loading");
  });

  it("items are ordered as served", () => {
    // The server sends expiring soonest first; the page never re-sorts (a later expiry stays where it was sent).
    const items = [
      item(3, "inline", { expiresAt: at(30) }),
      item(1, "open", { kind: "tool.call", expiresAt: at(60 * 5) }),
      item(2, "inline", { expiresAt: at(60 * 24) }),
    ];
    const out = render({ data: { items, total: 3, byConversation: {} } });
    expect(out).toContain('<ul aria-label="Waiting for you" data-testid="approvals-list"');
    expect(itemIdsOf(out)).toEqual([id(3), id(1), id(2)]);
    const open = out.slice(out.indexOf(`data-id="${id(1)}"`), out.indexOf(`data-id="${id(2)}"`));
    expect(open).toContain('data-testid="approval-item-open"');
    expect(open).toContain(`href="/approvals/${id(1)}"`);
    expect(open).not.toContain("approval-item-approve");
    const inline = out.slice(out.indexOf(`data-id="${id(3)}"`), out.indexOf(`data-id="${id(1)}"`));
    expect(inline).toContain('data-testid="approval-item-approve"');
    expect(inline).toContain('data-testid="approval-item-deny"');
    expect(inline).toContain("Expires in 30 min");
    expect(h1Of(out)).toContain('<span class="sr-only">, 3 waiting for you</span>');
    expect(out).not.toContain("approvals-cap");
  });

  it("shows the cap line", () => {
    const items = Array.from({ length: 100 }, (_, i) => item(i + 1));
    const out = render({ data: { items, total: 140, byConversation: {} } });
    expect(itemIdsOf(out)).toHaveLength(100);
    expect(out).toContain('data-testid="approvals-cap"');
    expect(out).toContain("Showing the first 100. Decide some to see more.");
    expect(h1Of(out)).toContain(", 140 waiting for you");
  });

  it("names the agent and kind, never a conversation without a pointer (D-36)", () => {
    const out = render({ data: { items: [item(1)], total: 1, byConversation: {} } });
    expect(out).toContain("Nova");
    expect(out).toContain("Memory");
    expect(out).toContain("5 min ago");
    expect(out).not.toContain("approval-item-where");
    expect(out).not.toContain("approval-item-go");
  });

  it("names where the item was raised and links to the message when the server sent a pointer", () => {
    const withPointer: InboxItem = {
      ...item(1),
      pointer: {
        conversationId: id(500),
        cardMessageId: id(501),
        route: `/agent/c/${id(500)}?m=${id(501)}`,
        where: { kind: "agent_chat", name: "Supplier contract" },
      },
    };
    const out = render({ data: { items: [withPointer], total: 1, byConversation: {} } });
    expect(out).toContain("in «Supplier contract»");
    expect(out).toContain('data-testid="approval-item-go"');
    expect(out).toContain(`href="/agent/c/${id(500)}?m=${id(501)}"`);
  });

  it("renders an agent-written title as text, never as markup", () => {
    const evil = item(1, "inline", {
      headline: { title: "<img src=x onerror=alert(1)>", context: null, requester: "Nova", tags: [] },
    });
    const out = render({ data: { items: [evil], total: 1, byConversation: {} } });
    expect(out).not.toContain("<img");
    expect(out).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });
});
