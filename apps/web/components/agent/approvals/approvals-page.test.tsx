import {
  type ApprovalDetail,
  type ApprovalSummary,
  type ConnectorProposalAdminList,
  type ConnectorProposalAdminView,
  type Device,
  type InboxItem,
  type InboxList,
  type InboxPointer,
  type InboxWhere,
  isAgentCardRoute,
  type ToolCallApprovalView,
  type WorkZoneProposalView,
} from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Check } from "lucide-react";
import type * as ReactModule from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { nextPendingHref } from "@/components/approvals/approval-review";
import type * as ButtonModule from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { agentKeys } from "@/lib/agent-queries";
import type * as ApiModule from "@/lib/api";
import { ApiRequestError, api } from "@/lib/api";
import { approvalKeys, useDecideApproval } from "@/lib/approval-queries";
import { inboxKeys } from "@/lib/inbox-queries";
import { proposalKeys } from "@/lib/proposal-queries";
import { queryKeys } from "@/lib/queries";
import { deviceListKey } from "@/lib/workzone-queries";
import { ApprovalItem, kindMeta } from "./approval-item";
import {
  type CopyContext,
  confirmCopyOf,
  DecisionButtons,
  DecisionConfirmView,
  type DecisionConfirmViewProps,
  decisionLabelsOf,
  ItemOutcome,
  inboxDecisionTarget,
  itemOpenHref,
  itemOutcomeOf,
} from "./approval-item-decision";
import {
  ApprovalsPage,
  approvalsPageReducer,
  ConnectorReviewHost,
  initialPageState,
  oldestFirst,
  proposalForItem,
  visibleItems,
} from "./approvals-page";
import { readMarkers, updateMarkers } from "./inbox-read";

type Recorded = Record<string, unknown>;

const h = vi.hoisted(() => ({
  /** Every button with a test id, by that id: the props of its last render (a test runs what pressing it runs). */
  controls: new Map<string, Record<string, unknown>>(),
  /** Every value a component's `useState` setter received, in order (a static render never re-renders). */
  sets: [] as unknown[],
  /** The props of the last review sheet rendered. */
  sheet: null as Record<string, unknown> | null,
}));

// Transparent recorders (07.26-32): a setter still sets and a button still renders exactly as before.
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof ReactModule>();
  const useState = ((init: unknown) => {
    const [value, set] = actual.useState(init);
    return [
      value,
      (next: unknown) => {
        h.sets.push(next);
        set(next);
      },
    ];
  }) as unknown as typeof actual.useState;
  return { ...actual, default: { ...actual, useState }, useState };
});
vi.mock("@/components/ui/button", async (importOriginal) => {
  const actual = await importOriginal<typeof ButtonModule>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Button: (props: Parameters<typeof actual.Button>[0]) => {
      const testId = (props as Recorded)["data-testid"];
      if (typeof testId === "string") h.controls.set(testId, props as Recorded);
      return createElement(actual.Button, props);
    },
  };
});
// Plan 21's sheet has its own tests (components/mcp/proposals.test.tsx): here only which proposal it opens and its props.
vi.mock("@/components/mcp/proposal-review-sheet", async () => {
  const { createElement } = await import("react");
  return {
    ProposalReviewSheet: (props: Recorded) => {
      h.sheet = props;
      return createElement("div", {
        "data-testid": "proposal-sheet",
        "data-proposal": props.proposalId ?? undefined,
        "data-open": props.proposalId !== null ? "true" : "false",
      });
    },
  };
});

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/agent/approvals",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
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

function render(seed: Seed, more?: (qc: QueryClient) => void): string {
  // `retryOnMount: false`: a seeded error stays an error on this first render instead of reading as a new load.
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  more?.(qc);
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
    expect(h1Of(out)).toContain("Pending");
    expect(h1Of(out)).not.toContain("waiting for you");
    expect(out).not.toContain('data-testid="unread-badge"');
  });

  it("empty shows approvals-empty copy", () => {
    const out = render({ data: { items: [], total: 0, byConversation: {} } });
    expect(out).toContain('data-testid="approvals-empty"');
    expect(out).toContain("Nothing waits for you");
    expect(out).toContain("When an agent needs your approval or asks you something, it shows up here.");
    expect(out.match(/role="tab"/g)).toHaveLength(3);
    expect(out.slice(out.indexOf('data-testid="approvals-empty"'))).not.toContain("<button");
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

  it("can prioritize older requests without changing the default expiry order", () => {
    const recent = item(1, "open", { createdAt: at(-4) });
    const older = item(2, "inline", { createdAt: at(-1500) });
    const sameAge: InboxItem = {
      type: "connection_request",
      request: { id: id(3), waitingCount: 2, openedAt: at(-1500), expiresAt: at(30) },
      pointer: null,
    };
    const items = [recent, older, sameAge];
    expect(oldestFirst(items)).toEqual([older, sameAge, recent]);
    expect(items).toEqual([recent, older, sameAge]);
    const out = render({ data: list(items) });
    expect(tagOf(out, "approvals-oldest")).toContain('aria-pressed="false"');
    expect(itemIdsOf(out)).toEqual([id(1), id(2), id(3)]);
  });

  it("keeps only bounded read markers, never titles or decision data", () => {
    const ids = Array.from({ length: 210 }, (_, i) => id(i));
    const marked = updateMarkers(new Set(), ids, true);
    expect(marked.size).toBe(200);
    expect(marked.has(id(1))).toBe(false);
    expect(marked.has(id(209))).toBe(true);
    expect(updateMarkers(marked, [id(209)], false).has(id(209))).toBe(false);
    expect(marked.has(id(209))).toBe(true);
    expect(readMarkers(JSON.stringify([...marked]))).toEqual(marked);
    for (const raw of [
      null,
      "broken",
      JSON.stringify(ids),
      JSON.stringify([id(3), "title"]),
      JSON.stringify(item(1)),
    ]) {
      expect(readMarkers(raw).size).toBe(0);
    }
  });

  it("offers a reading action on an Open-only row without changing the decision path", () => {
    const qc = new QueryClient();
    const toggle = vi.fn();
    const onLeave = vi.fn();
    const out = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <ApprovalItem
          item={item(1, "open")}
          read
          onToggleRead={toggle}
          announce={vi.fn()}
          onLeave={onLeave}
        />
      </QueryClientProvider>,
    );
    expect(tagOf(out, "approval-item-read")).toContain('aria-label="Mark as unread"');
    expect(tagOf(out, "approval-item-open")).toContain(`href="/approvals/${id(1)}"`);
    expect(out).not.toContain("approval-item-approve");
    const press = h.controls.get("approval-item-read")?.onClick as ((event: unknown) => void) | undefined;
    press?.({ nativeEvent: {} });
    expect(toggle).toHaveBeenCalledOnce();
    expect(onLeave).not.toHaveBeenCalled();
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

  it("opens advanced requests only at their card or Settings without exposing a name", () => {
    for (const pointer of [
      null,
      {
        conversationId: id(1),
        cardMessageId: id(2),
        route: "/agent/c/" + id(1),
        where: { kind: "dm" as const, name: "Hidden" },
      },
    ]) {
      const row: InboxItem = {
        type: "connection_request",
        request: { id: id(3), waitingCount: 2, openedAt: at(-3), expiresAt: at(30) },
        pointer,
      };
      const out = render({ data: { items: [row], total: 1, byConversation: {} } });
      expect(out).toContain("Turn on advanced connections");
      expect(out).toContain("2 people waiting");
      expect(out).toContain(pointer?.route ?? "/settings/mcp-servers#advanced");
      expect(out).not.toMatch(/Hidden|Go to message|>Approve<|>Deny</);
    }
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

// ---------------------------------------------------------------- 07.24-27: deciding each kind in place (D-03, D-36)

const list = (items: InboxItem[]): InboxList => ({ items, total: items.length, byConversation: {} });

/** One item's markup: from its article to the next item's (or the end). */
function itemOf(html: string, n: number): string {
  const start = html.indexOf(`data-id="${id(n)}"`);
  const next = html.indexOf('data-testid="approval-item"', start + 1);
  return html.slice(start, next < 0 ? undefined : next);
}

/** The opening tag of the element with this test id. */
const tagOf = (html: string, testId: string) =>
  new RegExp(`<[a-z]+[^>]*data-testid="${testId}"[^>]*>`).exec(html)?.[0] ?? "";

const pointerOf = (n: number, where: InboxWhere): InboxPointer => ({
  conversationId: id(500 + n),
  cardMessageId: id(600 + n),
  route: `/chat/dm/${id(500 + n)}?m=${id(600 + n)}`,
  where,
});

const toolCall = (n: number, pointer: InboxItem["pointer"] = null): InboxItem => ({
  type: "approval",
  decision: "inline",
  pointer,
  approval: approval(n, {
    kind: "tool.call",
    mode: "grant",
    headline: {
      title: "Send an email to compras@acme.example with the Q1 report",
      context: null,
      requester: "Nova for Sam Lee",
      tags: [],
      agent: { id: AGENT, displayName: "Nova" },
      chips: [
        { kind: "source", label: "Gmail", icon: "plug" },
        { kind: "tainted", label: "Outside content" },
      ],
    },
  }),
});

function workZone(
  n: number,
  blocked: WorkZoneProposalView["startBlocked"],
  finding: WorkZoneProposalView["finding"] = null,
) {
  const summary = approval(n, {
    kind: "work_zone.start",
    headline: {
      title: "Start a session in Website",
      context: "MacBook Pro · Claude Code",
      requester: "Nova for Sam Lee",
      tags: [],
      agent: { id: AGENT, displayName: "Nova" },
      chips: [{ kind: "device", label: "MacBook Pro", state: blocked ? "offline" : "online" }],
    },
  });
  const view: WorkZoneProposalView = {
    type: "work_zone_proposal",
    title: "Start a session in Website",
    project: { id: id(700), name: "Website", removed: false },
    device: { id: id(701), name: "MacBook Pro", online: blocked === null, usable: true },
    runtime: { id: "claude-code", label: "Claude Code", available: true },
    mode: "default",
    prompt: "Fix the footer",
    agent: { id: AGENT, displayName: "Nova" },
    requestedFor: { id: id(900), displayName: "Sam Lee" },
    origin: null,
    workSessionId: null,
    startBlocked: blocked,
    finding,
  };
  const detail: ApprovalDetail = { ...summary, view };
  const entry: InboxItem = { type: "approval", decision: "inline", pointer: null, approval: summary };
  return { entry, seed: (qc: QueryClient) => qc.setQueryData(approvalKeys.detail(id(n)), detail) };
}

describe("ApprovalItemDecision: each kind decides in place like its card (07.24-27, D-03)", () => {
  it("inboxDecisionTarget: the card's route with a pointer, the approval's without", () => {
    const pointed = toolCall(1, pointerOf(1, { kind: "agent_chat", name: "Supplier contract" }));
    expect(inboxDecisionTarget(pointed as Extract<InboxItem, { type: "approval" }>)).toEqual({
      kind: "card",
      messageId: id(601),
    });
    expect(inboxDecisionTarget(toolCall(2) as Extract<InboxItem, { type: "approval" }>)).toEqual({
      kind: "approval",
      id: id(2),
    });
  });

  it("a Work Zone proposal offers Start session, Dismiss and Review; a blocked Start says why", () => {
    const free = workZone(1, null);
    const out = render({ data: list([free.entry]) }, free.seed);
    expect(out).toMatch(/data-testid="approval-item-approve"[^>]*>.*Start session<\/button>/);
    expect(out).toMatch(/data-testid="approval-item-deny"[^>]*>.*Dismiss<\/button>/);
    expect(tagOf(out, "approval-item-review")).toContain(`href="/approvals/${id(1)}"`);
    expect(out).toMatch(/data-testid="approval-item-review"[^>]*>.*Review<\/a>/);
    expect(tagOf(out, "approval-item-approve")).not.toContain("aria-disabled=");
    expect(out).not.toContain("approval-item-blocked");

    const blocked = workZone(2, "device_offline");
    const html = render({ data: list([blocked.entry]) }, blocked.seed);
    const start = tagOf(html, "approval-item-approve");
    expect(start).toContain('aria-disabled="true"');
    const reasonId = /aria-describedby="([^"]+)"/.exec(start)?.[1];
    expect(reasonId).toBeTruthy();
    expect(html).toMatch(
      new RegExp(
        `<p[^>]*id="${reasonId}"[^>]*>MacBook Pro is offline. You can start it when the device is back.</p>`,
      ),
    );
  });

  it("ADR-0173: what a review found is read and answered on the item", () => {
    const found = workZone(5, null, {
      cause: "Totals are cut before the tax.",
      plan: "Round once.",
      files: ["src/totals.ts"],
      risk: "Low.",
      app: { id: id(800), name: "Improvements" },
      rows: 2,
    });
    // Written after outside content, so the list alone may not decide it (ADR-0181).
    const entry = { ...found.entry, decision: "open" } as InboxItem;
    const unread = render({ data: list([entry]) });
    expect(unread).toContain('data-testid="approval-item-open"');
    expect(unread).not.toContain('data-testid="approval-item-approve"');
    const html = render({ data: list([entry]) }, found.seed);
    expect(html).toMatch(/data-testid="approval-item-prompt"[^>]*>.*Fix the footer/);
    expect(html).not.toContain('data-testid="approval-item-open"');
    expect(html).toContain("Totals are cut before the tax.");
    expect(html).toContain("Low.");
    expect(html).toMatch(/data-testid="approval-item-approve"[^>]*>.*Start<\/button>/);
    expect(html).toMatch(/data-testid="approval-item-deny"[^>]*>.*Discard<\/button>/);
    expect(html).toMatch(/data-testid="approval-item-review"[^>]*>.*See prompt<\/a>/);
  });

  it("ADR-0181: any other proposal the server marks open only opens, also with its detail loaded", () => {
    const proposal = workZone(6, null);
    const html = render(
      { data: list([{ ...proposal.entry, decision: "open" } as InboxItem]) },
      proposal.seed,
    );
    expect(html).toContain('data-testid="approval-item-open"');
    expect(html).not.toContain('data-testid="approval-item-approve"');
  });

  it("a Work Zone item's device chip reads the live device, as Start's reason does (07.24-40)", () => {
    // The list was read while the device was online; it went offline since (live `useDevices`): the chip must not
    // keep saying Online beside "is offline".
    const stale = workZone(3, null);
    const live = (status: "online" | "offline") =>
      ({ id: id(701), name: "MacBook Pro", status, revokedAt: null, runtimes: [] }) as unknown as Device;
    const offline = render({ data: list([stale.entry]) }, (qc) => {
      stale.seed(qc);
      qc.setQueryData(queryKeys.me, {
        organization: { id: "org" },
        user: { id: "viewer" },
        sessionId: "login",
      });
      qc.setQueryData(deviceListKey("org", "viewer", "login"), { devices: [live("offline")] });
    });
    expect(offline).toContain("MacBook Pro is offline.");
    expect(offline).toContain("MacBook Pro · Offline");
    expect(offline).not.toContain("MacBook Pro · Online");

    // And back: a device the list read offline that is online now reads Online.
    const back = workZone(4, "device_offline");
    const online = render({ data: list([back.entry]) }, (qc) => {
      back.seed(qc);
      qc.setQueryData(queryKeys.me, {
        organization: { id: "org" },
        user: { id: "viewer" },
        sessionId: "login",
      });
      qc.setQueryData(deviceListKey("org", "viewer", "login"), { devices: [live("online")] });
    });
    expect(online).toContain("MacBook Pro · Online");
    // Without a live list (not loaded) the chip keeps the server's word.
    const plain = render({ data: list([back.entry]) }, back.seed);
    expect(plain).toContain("MacBook Pro · Offline");
  });

  it("HR and unknown kinds the server marks open offer only Open", () => {
    const hr = item(1, "open", { kind: "hr.month", headline: null });
    const other = item(2, "open", { kind: "custom.thing" });
    const out = render({ data: list([hr, other]) });
    for (const n of [1, 2]) {
      const one = itemOf(out, n);
      expect(tagOf(one, "approval-item-open")).toContain(`href="/approvals/${id(n)}"`);
      expect(one).not.toContain("approval-item-approve");
      expect(one).not.toContain("approval-item-deny");
      expect(one).not.toContain("approval-item-review");
    }
  });

  it("an HR item goes to the page that decides it, in the server's words, and is never decided here", () => {
    const headline = {
      title: "Payments to confirm · December 2026",
      context: "Check who gets paid and how much.",
      requester: "HR",
      tags: [],
      open: { label: "Open the month", target: "/hr/month?period=2026-12" },
    };
    const one = itemOf(render({ data: list([item(1, "open", { kind: "hr.month_confirm", headline })]) }), 1);
    expect(tagOf(one, "approval-item-open")).toContain('href="/hr/month?period=2026-12"');
    expect(one).toContain("Open the month");
    expect(one).not.toContain("Review request");
    expect(one).not.toContain("approval-item-approve");
  });

  it("an inline kind the client doesn't know stays Open (never upgraded)", () => {
    const out = render({ data: list([item(1, "inline", { kind: "custom.thing" })]) });
    expect(tagOf(out, "approval-item-open")).toContain(`href="/approvals/${id(1)}"`);
    expect(out).not.toContain("approval-item-approve");
  });

  it("tool.call: title, chips, Approve · Deny; memory adds Review changes; automation reads Create automation · Discard", () => {
    const memory = item(2);
    const automation = item(3, "inline", {
      kind: "automation.create",
      headline: {
        title: "Automation “Weekly digest”",
        context: "Every Monday at 9:00 · #ops",
        requester: "Nova for Sam Lee",
        tags: [],
        agent: { id: AGENT, displayName: "Nova" },
      },
    });
    const out = render({ data: list([toolCall(1), memory, automation]) });

    const tool = itemOf(out, 1);
    expect(tool).toContain("Send an email to compras@acme.example with the Q1 report");
    expect(tool).toContain("Gmail");
    expect(tool).toContain("Outside content");
    expect(tool).toMatch(/data-testid="approval-item-approve"[^>]*>.*Approve<\/button>/);
    expect(tool).toMatch(/data-testid="approval-item-deny"[^>]*>.*Deny<\/button>/);
    expect(tool).not.toContain("approval-title-link");
    expect(tool).not.toContain("approval-item-review");

    const mem = itemOf(out, 2);
    expect(mem).toMatch(/data-testid="approval-item-approve"[^>]*>.*Approve<\/button>/);
    expect(mem).toMatch(/data-testid="approval-item-deny"[^>]*>.*Deny<\/button>/);
    expect(tagOf(mem, "approval-item-review")).toContain(`href="/memory/proposals/${id(2)}"`);
    expect(mem).toMatch(/data-testid="approval-item-review"[^>]*>.*Review changes<\/a>/);

    const auto = itemOf(out, 3);
    expect(auto).toContain("Every Monday at 9:00 · #ops");
    expect(auto).toMatch(/data-testid="approval-item-approve"[^>]*>.*Create automation<\/button>/);
    expect(auto).toMatch(/data-testid="approval-item-deny"[^>]*>.*Discard<\/button>/);
  });

  it("offers the next tool review in order and returns to Pending for other item types", () => {
    const items = [toolCall(1), toolCall(2)];
    expect(nextPendingHref(items, id(1))).toBe(`/approvals/${id(2)}`);
    expect(nextPendingHref([toolCall(1)], id(1))).toBeNull();
    expect(nextPendingHref([item(2)], id(1))).toBe("/agent/approvals");
  });
  it("View conversation links to the pointer's route, and is absent with its where-raised text without one", () => {
    const pointed = toolCall(1, pointerOf(1, { kind: "channel", name: "ops" }));
    const out = render({ data: list([pointed, toolCall(2)]) });
    const one = itemOf(out, 1);
    expect(tagOf(one, "approval-item-go")).toContain(`href="/chat/dm/${id(501)}?m=${id(601)}"`);
    expect(one).toContain("in #ops");
    expect(one).toContain("View conversation");
    expect(tagOf(one, "approval-title-link")).toContain(`href="/approvals/${id(1)}"`);
    const two = itemOf(out, 2);
    expect(two).not.toContain("approval-item-go");
    expect(two).not.toContain("approval-item-where");
  });

  it("a request in a chat with your agent can be put away with its chat; never from the first chat or a channel (ADR-0156)", () => {
    const where = { kind: "agent_chat", name: "Supplier contract" } as const;
    const inChat = toolCall(1, pointerOf(1, where));
    const seed = (dmId: string | null) => (qc: QueryClient) =>
      qc.setQueryData(agentKeys.personal, {
        bots: [
          {
            id: AGENT,
            name: "Nova",
            avatarUrl: null,
            color: "emerald",
            status: "ready",
            dmId,
            unreadChats: 0,
          },
        ],
        max: 3,
        canCreate: true,
      });
    const out = render({ data: list([inChat]) }, seed(null));
    expect(out).toContain('data-testid="approval-item-archive"');
    expect(out).toContain("Archive chat");
    // Every decision stays where it was.
    expect(out).toContain('data-testid="approval-item-deny"');
    const chatId = inChat.pointer?.conversationId ?? "";
    expect(render({ data: list([inChat]) }, seed(chatId))).not.toContain("approval-item-archive");
    const channel = toolCall(1, pointerOf(1, { kind: "channel", name: "ops" }));
    expect(render({ data: list([channel]) }, seed(null))).not.toContain("approval-item-archive");
  });

  it("D-36: an item in a conversation the viewer can't read stays decidable and reveals nothing about it", () => {
    const readable = toolCall(1, pointerOf(1, { kind: "channel", name: "payroll-leads" }));
    const unreadable = toolCall(2);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
    qc.setQueryData(inboxKeys.all, list([readable, unreadable]));
    const out = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <ul>
          <ApprovalItem item={unreadable} onLeave={() => {}} announce={() => {}} />
        </ul>
      </QueryClientProvider>,
    );
    expect(out).toContain("Send an email to compras@acme.example with the Q1 report");
    expect(out).toContain('data-testid="approval-item-approve"');
    expect(out).toContain('data-testid="approval-item-deny"');
    expect(out).not.toContain("approval-item-go");
    expect(out).not.toContain("approval-item-where");
    expect(out).not.toContain("payroll-leads");
    for (const where of ["in «", "in #", "in your DM", "in a group DM", "in an AI chat", "in a channel"]) {
      expect(out).not.toContain(where);
    }
    const hrefs = [...out.matchAll(/href="([^"]*)"/g)].map((m) => (m[1] ?? "").replaceAll("&amp;", "&"));
    expect(hrefs.filter((h) => isAgentCardRoute(h))).toEqual([]);
  });
});

// ---------------------------------------------------------------- 07.24-27: every outcome of a decision (UI-SPEC § 3.4)

describe("Item outcomes: a lost race, an expiry, a change, a revoked right, offline (07.24-27, D-03)", () => {
  it("itemOutcomeOf maps both decision routes' answers", () => {
    const err = (status: number, code: string) => new ApiRequestError(status, code, "x");
    expect(itemOutcomeOf(err(409, "approval_already_decided"))).toBe("already");
    expect(itemOutcomeOf(err(409, "approval_expired"))).toBe("expired");
    expect(itemOutcomeOf(err(409, "approval_action_changed"))).toBe("changed");
    expect(itemOutcomeOf(err(403, "not_approver"))).toBe("not_yours");
    expect(itemOutcomeOf(err(403, "forbidden"))).toBe("not_yours");
    expect(itemOutcomeOf(err(0, "network_error"))).toBe("offline");
    expect(itemOutcomeOf(err(500, "internal"))).toBe("error");
    expect(itemOutcomeOf(err(404, "not_found"))).toBe("error");
    expect(itemOutcomeOf(new Error("boom"))).toBe("error");
  });

  it("ItemOutcome says each outcome in words; a changed request offers Open and no Approve", () => {
    const already = renderToStaticMarkup(<ItemOutcome outcome="already" id={id(1)} />);
    expect(already).toContain('data-testid="approval-item-already"');
    expect(already).toContain("lucide-circle-check");
    expect(already).toContain("Already decided");

    const expired = renderToStaticMarkup(<ItemOutcome outcome="expired" id={id(1)} />);
    expect(expired).toContain("lucide-hourglass");
    expect(expired).toContain("Expired");

    const notYours = renderToStaticMarkup(<ItemOutcome outcome="not_yours" id={id(1)} />);
    expect(notYours).toContain("You can&#x27;t decide this anymore.");

    const changed = renderToStaticMarkup(<ItemOutcome outcome="changed" id={id(1)} />);
    expect(changed).toContain("This request changed. Open it to review again.");
    expect(tagOf(changed, "approval-item-open")).toContain(`href="/approvals/${id(1)}"`);
    expect(changed).not.toContain("approval-item-approve");
  });

  it("an item showing an outcome replaces its decisions with it", () => {
    const qc = new QueryClient();
    const markup = (outcome: "already" | "changed") =>
      renderToStaticMarkup(
        <QueryClientProvider client={qc}>
          <ul>
            <ApprovalItem item={toolCall(1)} outcome={outcome} onLeave={() => {}} announce={() => {}} />
          </ul>
        </QueryClientProvider>,
      );
    const already = markup("already");
    expect(already).toContain('data-testid="approval-item-already"');
    expect(already).not.toContain("approval-item-approve");
    expect(already).not.toContain("approval-item-deny");
    const changed = markup("changed");
    expect(changed).toContain('data-testid="approval-item-changed"');
    expect(changed).not.toContain("approval-item-approve");
  });

  it("a deciding item spins on the pressed button and disables every decision button", () => {
    const labels = decisionLabelsOf("tool.call");
    if (!labels) throw new Error("tool.call has labels");
    const out = renderToStaticMarkup(
      <DecisionButtons
        id={id(1)}
        labels={labels}
        deciding="approved"
        blockedBy={null}
        desktop
        onAsk={() => {}}
      />,
    );
    const approve = /<button[^>]*data-testid="approval-item-approve"[^>]*>.*?<\/button>/.exec(out)?.[0] ?? "";
    const deny = /<button[^>]*data-testid="approval-item-deny"[^>]*>.*?<\/button>/.exec(out)?.[0] ?? "";
    expect(approve).toContain("animate-spin");
    expect(approve).toContain("Approve");
    expect(deny).not.toContain("animate-spin");
    expect(tagOf(approve, "approval-item-approve")).toMatch(/\sdisabled=""/);
    expect(tagOf(deny, "approval-item-deny")).toMatch(/\sdisabled=""/);
  });

  it("the page's status node says the outcome, and an item showing one stays listed after the server dropped it", () => {
    const one = toolCall(1);
    const two = toolCall(2);
    let s = approvalsPageReducer(initialPageState(), { type: "hold", item: one, after: null });
    s = approvalsPageReducer(s, { type: "outcome", item: one, outcome: "already", after: null });
    expect(s.status).toBe("Already decided");
    const ids = (items: InboxItem[]) => items.map((i) => (i.type === "approval" ? i.approval.id : ""));
    // The refetch no longer lists it: it stays where it was until it leaves.
    expect(ids(visibleItems([two], s.held, s.left))).toEqual([id(1), id(2)]);
    // Releasing the decision does not drop an item that is showing an outcome.
    s = approvalsPageReducer(s, { type: "release", id: id(1) });
    expect(s.held.has(id(1))).toBe(true);
    s = approvalsPageReducer(s, { type: "left", id: id(1) });
    expect(ids(visibleItems([two], s.held, s.left))).toEqual([id(2)]);
    const after = { item: two, after: null };
    expect(approvalsPageReducer(s, { type: "outcome", outcome: "expired", ...after }).status).toBe("Expired");
    expect(approvalsPageReducer(s, { type: "outcome", outcome: "not_yours", ...after }).status).toBe(
      "You can't decide this anymore.",
    );
  });
});

// ---------------------------------------------------------------- 07.24-27: confirmations with the exact values (U-2)

const toolView: ToolCallApprovalView = {
  type: "tool_call",
  title: "Send an email to compras@acme.example with the Q1 report",
  tool: "m1a2b3c4d__send_email",
  source: { kind: "connector", name: "Gmail", account: "requester", keyName: null },
  target: null,
  preview: [{ key: "to", label: "To", value: "compras@acme.example" }],
  truncated: false,
  argumentsJson: '{\n  "to": "compras@acme.example"\n}',
  argumentsBytes: 33,
  notices: { hiddenCharacters: false, maskedSecret: false },
  tainted: false,
  agent: { id: AGENT, displayName: "Nova" },
  requestedFor: { id: id(900), displayName: "Sam Lee" },
  approverLabel: "Waiting for a lead of Sales",
  policy: null,
  audience: {
    origin: { kind: "dm", name: null },
    conversationReaders: 1,
    detailReaders: 2,
    messageRoute: null,
  },
  useBy: null,
  usedAt: null,
};

const copyCtx = (summary: ApprovalSummary, detail: ApprovalDetail | null = null): CopyContext => ({
  approval: summary,
  detail,
  agent: "Nova",
  meId: id(901),
});

function confirmView(p: Partial<DecisionConfirmViewProps> = {}): string {
  const summary = (toolCall(1) as Extract<InboxItem, { type: "approval" }>).approval;
  const copy = confirmCopyOf(copyCtx(summary, { ...summary, view: toolView }));
  const props: DecisionConfirmViewProps = {
    outcome: "approved",
    copy: copy.approved,
    agent: "Nova",
    approveIcon: Check,
    gate: { state: "ready" },
    values: { json: toolView.argumentsJson, bytes: toolView.argumentsBytes },
    failedText: "Couldn't load the values. Open it to review.",
    openHref: `/approvals/${id(1)}`,
    block: null,
    note: "",
    onNote: () => {},
    noteId: "n",
    busy: false,
    onCancel: () => {},
    onConfirm: () => {},
    ...p,
  };
  return renderToStaticMarkup(
    <Dialog open>
      <DecisionConfirmView {...props} />
    </Dialog>,
  );
}

const submitOf = (html: string) => tagOf(html, "approval-item-confirm-submit");
const isDisabled = (tag: string) => /\sdisabled=""/.test(tag);

describe("Confirmations show the card's copy and the exact values (07.24-27, U-2)", () => {
  it("approving a tool call shows the values Nova will send, and Approve only once they are shown", () => {
    const out = confirmView();
    expect(out).toContain("Approve this action?");
    expect(out).toContain(
      "Nova can run send_email once, with exactly these values, within 15 minutes. It runs with Sam Lee&#x27;s account.",
    );
    const region = tagOf(out, "approval-item-values");
    expect(region).toContain('role="region"');
    expect(region).toContain('aria-label="Values Nova will send"');
    expect(region).toContain("max-h-64 overflow-auto rounded-lg bg-muted/50");
    expect(out).toContain('data-testid="arguments-view"');
    expect(out).toContain("compras@acme.example");
    expect(isDisabled(submitOf(out))).toBe(false);
    expect(out).toContain("Note (optional)");
  });

  it("while the values load Approve is disabled under a skeleton; a failed load offers Open instead", () => {
    const loading = confirmView({ gate: { state: "loading" }, values: null });
    expect(loading).toMatch(/data-slot="skeleton"[^>]*class="[^"]*h-24/);
    expect(loading).not.toContain("approval-item-values");
    expect(isDisabled(submitOf(loading))).toBe(true);

    const failed = confirmView({ gate: { state: "failed" }, values: null });
    expect(failed).toContain("Couldn&#x27;t load the values. Open it to review.");
    expect(tagOf(failed, "approval-item-open")).toContain(`href="/approvals/${id(1)}"`);
    expect(isDisabled(submitOf(failed))).toBe(true);

    const changed = confirmView({ gate: { state: "changed" }, values: null });
    expect(changed).toContain("This request changed. Open it to review again.");
    expect(isDisabled(submitOf(changed))).toBe(true);
  });

  it("each kind asks exactly what its card asks, with a note where the card has one", () => {
    const tool = confirmCopyOf(copyCtx((toolCall(1) as Extract<InboxItem, { type: "approval" }>).approval));
    expect(tool.denied).toMatchObject({ title: "Deny this action?", confirm: "Deny", note: true });
    expect(tool.denied.body).toBe("Nova won't run it. The person who asked sees that you denied it.");

    const memory = confirmCopyOf(copyCtx(approval(2)));
    expect(memory.approved).toMatchObject({
      title: "Approve and apply?",
      confirm: "Approve and apply",
      note: true,
    });
    expect(memory.approved.body).toBe(
      "“Append to clients/acme-2.md” is saved to your private memory with Nova.",
    );
    expect(memory.denied).toMatchObject({ title: "Deny this proposal?", confirm: "Deny", note: true });

    const auto = confirmCopyOf(
      copyCtx(
        approval(3, {
          kind: "automation.create",
          headline: { title: "Automation “Weekly digest”", context: null, requester: "Nova", tags: [] },
        }),
      ),
    );
    expect(auto.approved).toMatchObject({
      title: "Create “Weekly digest”?",
      confirm: "Create automation",
      note: false,
    });
    expect(auto.denied).toMatchObject({ title: "Discard “Weekly digest”?", confirm: "Discard", note: false });
    expect(auto.denied.body).toBe("Nothing is created. Nova is told you discarded it.");

    const wz = workZone(4, null);
    const wzSummary = (wz.entry as Extract<InboxItem, { type: "approval" }>).approval;
    const start = confirmCopyOf(copyCtx(wzSummary));
    expect(start.approved).toMatchObject({
      title: "Start this session?",
      confirm: "Start session",
      note: false,
    });
    expect(start.denied).toMatchObject({ title: "Dismiss this proposal?", confirm: "Dismiss", note: true });

    // A deny dialog with a note: labelled, bounded, its placeholder the card's.
    const deny = confirmView({ outcome: "denied", copy: tool.denied, gate: null, values: null });
    expect(deny).toContain("Deny this action?");
    expect(deny).toMatch(/<label[^>]*for="n"[^>]*>Note \(optional\)<\/label>/);
    expect(tagOf(deny, "approval-item-note-input")).toContain('maxLength="280"');
    expect(tagOf(deny, "approval-item-note-input")).toContain('placeholder="Tell them why"');
    expect(deny).not.toContain("approval-item-values");
    expect(isDisabled(submitOf(deny))).toBe(false);

    // No note where the card has none.
    expect(confirmView({ outcome: "approved", copy: auto.approved, gate: null, values: null })).not.toContain(
      "Note (optional)",
    );
  });

  function decisionHook(qc: QueryClient) {
    const hook: { decide: ReturnType<typeof useDecideApproval> | null } = { decide: null };
    function Probe() {
      hook.decide = useDecideApproval();
      return null;
    }
    renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <Probe />
      </QueryClientProvider>,
    );
    const decide = hook.decide;
    if (!decide) throw new Error("no hook");
    return decide;
  }

  it("shows the server's denial before the detail refresh, only on the exact reviewed action", async () => {
    const qc = new QueryClient();
    const decide = decisionHook(qc);
    const request = { id: id(2), outcome: "denied" as const, actionHash: HASH };
    const pending = approval(2, { kind: "tool.call", mode: "grant" });
    const denied: ApprovalSummary = {
      ...pending,
      status: "denied",
      decidedBy: { id: id(901), displayName: "Marta" },
      decidedAt: at(0),
      viewerCan: [],
      decisionNote: "Wrong customer",
    };
    const key = approvalKeys.detail(pending.id);
    const send = async () => {
      vi.mocked(api.post).mockResolvedValueOnce(denied);
      await decide.mutateAsync(request);
    };
    await send();
    expect(qc.getQueryData(key)).toBeUndefined();
    const changed = { ...pending, actionHash: "b".repeat(64), view: toolView };
    qc.setQueryData(key, changed);
    await send();
    expect(qc.getQueryData(key)).toEqual(changed);
    const confirmed = { ...pending, view: toolView };
    qc.setQueryData(key, confirmed);
    await send();
    expect(qc.getQueryData(key)).toEqual({ ...denied, view: toolView });
    expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
    // A delayed response must not overwrite a subsequent transition.
    const applied = { ...confirmed, status: "applied", viewerCan: [] };
    qc.setQueryData(key, applied);
    await send();
    expect(qc.getQueryData(key)).toEqual(applied);
  });

  it("useDecideApproval refreshes the viewer's inbox after every decision, failed ones included", async () => {
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, "invalidateQueries");
    const decide = decisionHook(qc);
    vi.mocked(api.post).mockResolvedValueOnce(approval(1, { status: "applied" }));
    await decide.mutateAsync({ id: id(1), outcome: "approved", actionHash: HASH });
    expect(spy).toHaveBeenCalledWith({ queryKey: inboxKeys.all });

    spy.mockClear();
    vi.mocked(api.post).mockRejectedValueOnce(new ApiRequestError(409, "approval_already_decided", "x"));
    await expect(decide.mutateAsync({ id: id(1), outcome: "denied", actionHash: HASH })).rejects.toThrow();
    expect(spy).toHaveBeenCalledWith({ queryKey: inboxKeys.all });
  });
});

// ---------------------------------------------------------------- 07.26-32: the Profile and Connector rows (D-61)

describe("07.26 kinds: Profile opens the card, Connector reviews in place (D-61, U-4, U-14, UI-SPEC § 2.5, § 7.5)", () => {
  const ANA_CHAT = id(800);
  const PROFILE_MESSAGE = id(801);
  const PROPOSAL = id(810);

  const profileItem = (pointer: InboxPointer | null): Extract<InboxItem, { type: "approval" }> => ({
    type: "approval",
    decision: "open",
    pointer,
    approval: approval(20, {
      kind: "memory.profile",
      mode: "server_apply",
      headline: {
        title: "Your profile for Nova",
        context: "7 sections",
        requester: "Nova for Ana García",
        tags: [],
        agent: { id: AGENT, displayName: "Nova" },
      },
    }),
  });
  const anaPointer: InboxPointer = {
    conversationId: ANA_CHAT,
    cardMessageId: PROFILE_MESSAGE,
    route: `/agent/c/${ANA_CHAT}?m=${PROFILE_MESSAGE}`,
    where: { kind: "agent_chat", name: "Nova" },
  };
  const connectorItem = (): Extract<InboxItem, { type: "approval" }> => ({
    type: "approval",
    decision: "open",
    pointer: null,
    approval: approval(21, {
      kind: "connector.add",
      mode: "server_apply",
      requestedBy: { agentId: null, userId: id(901), displayName: "Ana García" },
      headline: {
        title: "Add mcp.holded.com?",
        context: "Proposed by Ana García",
        requester: "Ana García",
        tags: [],
        chips: [{ kind: "source", label: "Directory", icon: "plug" }],
      },
    }),
  });
  const proposal = (over: Partial<ConnectorProposalAdminView> = {}): ConnectorProposalAdminView => ({
    id: PROPOSAL,
    url: "https://mcp.holded.com/mcp",
    host: "mcp.holded.com",
    note: null,
    source: "directory",
    registryName: null,
    registryVersion: null,
    directoryId: null,
    authHint: null,
    status: "pending",
    reason: null,
    serverId: null,
    conversationId: null,
    agentId: null,
    agentName: null,
    createdAt: at(-60),
    decidedAt: null,
    expiresAt: at(60 * 24 * 30),
    proposer: { id: id(901), name: "Ana García" },
    decidedBy: null,
    approvalRequestId: id(21),
    ...over,
  });
  const pendingList = (proposals: ConnectorProposalAdminView[]): ConnectorProposalAdminList => ({
    proposals,
    pendingCount: proposals.length,
  });

  it("kindMeta: memory.profile is Profile with IdCard, connector.add is Connector with Plug", () => {
    expect(kindMeta("memory.profile").label).toBe("Profile");
    expect(kindMeta("connector.add").label).toBe("Connector");
    expect(kindMeta("work_connector.call").label).toBe("Connector");
    const icon = (kind: string) => {
      const Icon = kindMeta(kind).icon;
      return renderToStaticMarkup(<Icon />);
    };
    expect(icon("memory.profile")).toContain("lucide-id-card");
    expect(icon("connector.add")).toContain("lucide-plug");
  });

  it("Ana's memory.profile row reads Profile and offers only Open, to the card's message, with no Go to message", () => {
    const entry = profileItem(anaPointer);
    const out = render({ data: list([entry]) });
    const row = itemOf(out, 20);
    expect(row).toContain('data-kind="memory.profile"');
    expect(row).toMatch(/lucide-id-card[^>]*>[\s\S]*?Profile</);
    expect(row).toContain("Your profile for Nova");
    expect(row.match(/data-testid="approval-item-open"/g)).toHaveLength(1);
    expect(tagOf(row, "approval-item-open")).toContain(`href="/agent/c/${ANA_CHAT}?m=${PROFILE_MESSAGE}"`);
    expect(row).not.toContain("approval-item-go");
    expect(row).not.toContain("approval-item-approve");
    expect(row).not.toContain("approval-item-deny");
    expect(row).not.toContain("approval-item-review");
    // Without a pointer (a chat the viewer no longer reads) Open goes to the review, fail closed.
    const bare = render({ data: list([profileItem(null)]) });
    expect(tagOf(bare, "approval-item-open")).toContain(`href="/approvals/${id(20)}"`);
  });

  it("itemOpenHref: a profile's pointer route, else /approvals/<id> for every kind", () => {
    expect(itemOpenHref(profileItem(anaPointer))).toBe(`/agent/c/${ANA_CHAT}?m=${PROFILE_MESSAGE}`);
    expect(itemOpenHref(profileItem(null))).toBe(`/approvals/${id(20)}`);
    const tool = toolCall(3, pointerOf(3, { kind: "agent_chat", name: "Supplier contract" }));
    expect(itemOpenHref(tool as Extract<InboxItem, { type: "approval" }>)).toBe(`/approvals/${id(3)}`);
  });

  it("Sam's connector.add row reads Connector and offers only Review; pressing it opens the review host, never a GET before", () => {
    h.controls.clear();
    h.sets.length = 0;
    h.sheet = null;
    vi.mocked(api.get).mockClear();
    vi.mocked(api.post).mockClear();
    const entry = connectorItem();
    let qc: QueryClient | null = null;
    const out = render({ data: list([entry]) }, (c) => {
      qc = c;
    });
    const row = itemOf(out, 21);
    expect(row).toContain('data-kind="connector.add"');
    expect(row).toMatch(/lucide-plug[^>]*>[\s\S]*?Connector</);
    expect(row).toContain("Add mcp.holded.com?");
    expect(row.match(/data-testid="approval-item-review"/g)).toHaveLength(1);
    const review = tagOf(row, "approval-item-review");
    expect(review).toContain("max-lg:min-h-11");
    expect(review).toContain("max-lg:min-w-11");
    expect(review).toContain("whitespace-normal");
    expect(review).toContain("h-auto");
    expect(row).toMatch(/data-testid="approval-item-review"[^>]*>[\s\S]*?Review[\s\S]*?lucide-arrow-right/);
    for (const absent of ["approval-item-approve", "approval-item-deny", "approval-item-open"]) {
      expect(row).not.toContain(absent);
    }
    // Nothing is mounted (or asked for) before an approver presses Review.
    expect(out).not.toContain("proposal-sheet");
    expect(h.sheet).toBeNull();
    const cache = (qc as QueryClient | null)?.getQueryCache();
    expect(cache?.find({ queryKey: proposalKeys.list("pending") })).toBeUndefined();
    expect(api.get).not.toHaveBeenCalled();

    // Press Review: the page holds the item for review (the host mounts on the next render).
    const press = h.controls.get("approval-item-review")?.onClick as (() => void) | undefined;
    expect(press).toBeTypeOf("function");
    press?.();
    expect(h.sets).toContainEqual(entry);
    expect(api.post).not.toHaveBeenCalled();
  });

  it("the review host opens ProposalReviewSheet on the proposal whose approval request is the item's", () => {
    h.sheet = null;
    const entry = connectorItem();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(
      proposalKeys.list("pending"),
      pendingList([proposal({ id: id(811), approvalRequestId: id(99) }), proposal()]),
    );
    const out = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <ConnectorReviewHost item={entry} onLeave={() => {}} announce={() => {}} onEnd={() => {}} />
      </QueryClientProvider>,
    );
    expect(out).toContain(`data-proposal="${PROPOSAL}"`);
    // `h.sheet` was reset above; the render set it again (TypeScript cannot see that).
    expect((h.sheet as Recorded | null)?.proposalId).toBe(PROPOSAL);
    // No match yet (the list is still loading): the sheet stays closed.
    const loading = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <ConnectorReviewHost item={entry} onLeave={() => {}} announce={() => {}} onEnd={() => {}} />
      </QueryClientProvider>,
    );
    expect(loading).toContain('data-open="false"');
  });

  it("deciding in the sheet removes the row and announces it, with no toast of the page; closing keeps the row", () => {
    h.sheet = null;
    const entry = connectorItem();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(proposalKeys.list("pending"), pendingList([proposal()]));
    const onLeave = vi.fn();
    const announce = vi.fn();
    const onEnd = vi.fn();
    renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <ConnectorReviewHost item={entry} onLeave={onLeave} announce={announce} onEnd={onEnd} />
      </QueryClientProvider>,
    );
    const sheet = h.sheet as { onDecided: (o: string) => void; onOpenChange: (open: boolean) => void } | null;
    sheet?.onOpenChange(false);
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(onLeave).not.toHaveBeenCalled();
    sheet?.onDecided("approved");
    expect(onLeave).toHaveBeenCalledWith(id(21));
    expect(announce).toHaveBeenCalledWith("Decided: Add mcp.holded.com?");
    expect(api.post).not.toHaveBeenCalled();
  });

  it("proposalForItem: only the pending proposal of the item's approval request, else null (fail closed)", () => {
    const entry = connectorItem();
    expect(proposalForItem([proposal()], entry)?.id).toBe(PROPOSAL);
    expect(proposalForItem([proposal({ approvalRequestId: id(99) })], entry)).toBeNull();
    expect(proposalForItem([proposal({ approvalRequestId: null })], entry)).toBeNull();
    for (const status of ["approved", "rejected", "withdrawn", "expired"] as const) {
      expect(proposalForItem([proposal({ status })], entry), status).toBeNull();
    }
    expect(proposalForItem([], entry)).toBeNull();
  });

  it("neither kind decides inline: no labels, and rendering sends nothing", () => {
    expect(decisionLabelsOf("memory.profile")).toBeNull();
    expect(decisionLabelsOf("connector.add")).toBeNull();
    vi.mocked(api.post).mockClear();
    render({ data: list([profileItem(anaPointer), connectorItem()]) });
    expect(api.post).not.toHaveBeenCalled();
  });

  it("without onReview (an item outside the page) a connector.add row falls back to Open, fail closed", () => {
    const entry = connectorItem();
    const qc = new QueryClient();
    const out = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <ul>
          <ApprovalItem item={entry} onLeave={() => {}} announce={() => {}} />
        </ul>
      </QueryClientProvider>,
    );
    expect(tagOf(out, "approval-item-open")).toContain(`href="/approvals/${id(21)}"`);
    expect(out).not.toContain("approval-item-review");
  });
});
