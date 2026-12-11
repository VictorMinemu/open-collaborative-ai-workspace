import type { ConnectorProposal, ConnectorProposalList } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError, api } from "@/lib/api";
import { proposalKeys } from "@/lib/proposal-queries";
import { MyProposals, sortMyProposals, WithdrawProposalDialog } from "./my-proposals";

/**
 * A member's own connector proposals in Settings › Connections (07.26 D-27, D-28; UI-SPEC § 7.2), rendered to static
 * markup in node: buttons are recorded with their props by test id so a test runs what pressing one runs, against a
 * real query client and a mocked `@/lib/api`; the confirm dialog renders in place.
 */

type Recorded = Record<string, unknown>;

const h = vi.hoisted(() => ({
  controls: new Map<string, Record<string, unknown>>(),
  dialog: null as Record<string, unknown> | null,
}));

const record = (props: Recorded) => {
  const testId = props["data-testid"];
  if (typeof testId === "string") h.controls.set(testId, props);
};

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/settings/connections",
  useSearchParams: () => new URLSearchParams(""),
}));
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
vi.mock("@/components/ui/button", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/button")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Button: (props: Parameters<typeof actual.Button>[0]) => {
      record(props as Recorded);
      return createElement(actual.Button, props);
    },
  };
});
vi.mock("@/components/ui/dialog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/dialog")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Dialog: (props: Parameters<typeof actual.Dialog>[0]) =>
      props.open ? createElement(actual.Dialog, props) : null,
    DialogContent: ({ children, ...p }: Record<string, unknown> & { children: ReactNode }) => {
      h.dialog = p;
      return createElement("div", { role: "dialog", "data-testid": p["data-testid"] }, children);
    },
  };
});

/** 12:00 in Madrid on Friday 11 December 2026. */
const NOW = new Date("2026-12-11T11:00:00.000Z").getTime();
const id = (n: number) => `7a1e2b3c-4d5e-4f60-8a71-${n.toString(16).padStart(12, "0")}`;
const day = (d: number) => `2026-12-${String(d).padStart(2, "0")}T12:00:00.000Z`;

function proposal(n: number, over: Partial<ConnectorProposal> = {}): ConnectorProposal {
  return {
    id: id(100 + n),
    url: "https://mcp.holded.com/mcp",
    host: "mcp.holded.com",
    note: "<b>We send</b> invoices",
    source: "directory",
    registryName: null,
    registryVersion: null,
    directoryId: "holded",
    authHint: { kind: "oauth", host: "app.holded.com" },
    status: "pending",
    reason: null,
    serverId: null,
    conversationId: id(50),
    agentId: id(51),
    agentName: "Nova",
    createdAt: day(9),
    decidedAt: null,
    expiresAt: "2027-01-08T12:00:00.000Z",
    ...over,
  };
}

const waiting = proposal(1);

function client(proposals?: ConnectorProposal[]): QueryClient {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  if (proposals) qc.setQueryData<ConnectorProposalList>(proposalKeys.mine, { proposals });
  return qc;
}

const wrap = (qc: QueryClient, node: ReactNode) =>
  renderToStaticMarkup(<QueryClientProvider client={qc}>{node}</QueryClientProvider>);

function control(key: string): Recorded {
  const props = h.controls.get(key);
  if (!props) throw new Error(`no control recorded as ${key}`);
  return props;
}

/** One `my-proposal` row's markup by its proposal id. */
function rowOf(html: string, proposalId: string): string {
  const at = html.indexOf(`data-proposal="${proposalId}"`);
  const start = html.lastIndexOf("<li", at);
  return html.slice(start, html.indexOf("</li>", at) + 5);
}

const count = (html: string, needle: string) => html.split(needle).length - 1;

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterAll(() => {
  vi.useRealTimers();
});
beforeEach(() => {
  h.controls.clear();
  h.dialog = null;
  vi.mocked(api.get).mockReturnValue(new Promise(() => {}));
});
afterEach(() => {
  vi.mocked(toast.success).mockReset();
  vi.mocked(toast.error).mockReset();
  for (const fn of [api.get, api.post, api.put, api.del, api.patch]) vi.mocked(fn).mockReset();
});

describe("MyProposals", () => {
  it("Waiting with Withdraw: the host, the date and chat, the note as text, the badge and Withdraw", () => {
    const html = wrap(client([waiting]), <MyProposals />);
    expect(html).toContain(">My proposals<");
    expect(html).toContain('<ul aria-label="My proposals"');
    expect(count(html, 'data-testid="my-proposal"')).toBe(1);
    const row = rowOf(html, waiting.id);
    expect(row).toContain('data-status="pending"');
    expect(row).toContain("lucide-globe");
    expect(row).toMatch(/<span class="[^"]*font-mono[^"]*"[^>]*>mcp\.holded\.com<\/span>/);
    expect(row).toContain("9 Dec · from your chat with Nova");
    expect(row).toContain("&lt;b&gt;We send&lt;/b&gt; invoices");
    expect(row).not.toContain("<b>We send</b>");
    expect(row).toContain("Waiting for review");
    expect(row).toContain('data-testid="my-proposal-withdraw"');
    expect(row).toContain(">Withdraw<");
    const withdraw = control("my-proposal-withdraw");
    expect(withdraw.variant).toBe("ghost");
    expect(String(withdraw.className)).toContain("max-lg:h-11");
    // Pressing it only asks: nothing is sent before the confirmation.
    (withdraw.onClick as () => void)();
    expect(api.post).not.toHaveBeenCalled();
  });

  it("Withdraw this proposal? confirms, posts to withdraw and reads the member's list again", async () => {
    const qc = client([waiting]);
    const invalidate = vi.spyOn(qc, "invalidateQueries");
    const onDone = vi.fn();
    const html = wrap(qc, <WithdrawProposalDialog proposal={waiting} onCancel={() => {}} onDone={onDone} />);
    expect(html).toContain('data-testid="withdraw-proposal-dialog"');
    expect(html).toContain("Withdraw this proposal?");
    expect(html).toContain("Admins won&#x27;t see it anymore.");
    expect(html).toContain(">Keep it<");
    expect(control("withdraw-proposal-keep").ref).toBe(h.dialog?.initialFocus);
    vi.mocked(api.post).mockResolvedValueOnce({});
    (control("withdraw-proposal-confirm").onClick as () => void)();
    await vi.waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(api.post).toHaveBeenCalledWith(`/api/v1/connector-proposals/${waiting.id}/withdraw`);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["my-connector-proposals"] });
  });

  it("a failed withdraw says so; offline says the offline sentence", async () => {
    vi.mocked(api.post).mockRejectedValueOnce(new ApiRequestError(500, "boom", "boom"));
    const onDone = vi.fn();
    wrap(
      client([waiting]),
      <WithdrawProposalDialog proposal={waiting} onCancel={() => {}} onDone={onDone} />,
    );
    (control("withdraw-proposal-confirm").onClick as () => void)();
    await vi.waitFor(() =>
      expect(vi.mocked(toast.error)).toHaveBeenCalledWith("Couldn't withdraw the proposal. Try again."),
    );
    expect(onDone).not.toHaveBeenCalled();

    vi.mocked(api.post).mockRejectedValueOnce(new ApiRequestError(0, "network_error", "Can't reach"));
    (control("withdraw-proposal-confirm").onClick as () => void)();
    await vi.waitFor(() =>
      expect(vi.mocked(toast.error)).toHaveBeenLastCalledWith(
        "You're offline. Try again when you're back online.",
      ),
    );
  });

  it("Approved with Connect: an outline link to the connector's row", () => {
    const approved = proposal(2, { status: "approved", serverId: id(70), decidedAt: day(10) });
    const row = rowOf(wrap(client([approved]), <MyProposals />), approved.id);
    expect(row).toContain('data-status="approved"');
    expect(row).toContain("Approved");
    expect(row).toContain(`href="/settings/connections?connector=${id(70)}"`);
    expect(row).toContain(">Connect<");
    expect(row).not.toContain('data-testid="my-proposal-withdraw"');
  });

  it("Not approved with reason as plain text", () => {
    const rejected = proposal(3, { status: "rejected", reason: "<script>x</script> no", decidedAt: day(10) });
    const row = rowOf(wrap(client([rejected]), <MyProposals />), rejected.id);
    expect(row).toContain("Not approved");
    expect(row).toMatch(/bg-muted\/50[^>]*>[\s\S]*&lt;script&gt;x&lt;\/script&gt; no/);
    expect(row).not.toContain("<script>");
  });

  it("Expired and Withdrawn have outline badges and no actions; from Settings reads so", () => {
    const expired = proposal(4, { status: "expired", decidedAt: day(8) });
    const withdrawn = proposal(5, {
      status: "withdrawn",
      decidedAt: day(7),
      conversationId: null,
      agentId: null,
      agentName: null,
      createdAt: day(5),
    });
    const html = wrap(client([expired, withdrawn]), <MyProposals />);
    const e = rowOf(html, expired.id);
    const w = rowOf(html, withdrawn.id);
    expect(e).toContain("Expired");
    expect(w).toContain("Withdrawn");
    expect(w).toContain("5 Dec · from Settings");
    for (const row of [e, w]) {
      expect(row).toContain("border-border text-muted-foreground");
      expect(row).not.toContain("<button");
      expect(row).not.toContain("<a ");
    }
  });

  it("Order: waiting proposals first, then the rest newest first", () => {
    const list = [
      proposal(1, { status: "approved", createdAt: day(1), serverId: id(70) }),
      proposal(2, { status: "pending", createdAt: day(2) }),
      proposal(3, { status: "rejected", createdAt: day(6) }),
      proposal(4, { status: "pending", createdAt: day(4) }),
    ];
    expect(sortMyProposals(list).map((p) => p.id)).toEqual([id(104), id(102), id(103), id(101)]);
    const html = wrap(client(list), <MyProposals />);
    const order = [...html.matchAll(/data-proposal="([^"]+)"/g)].map((m) => m[1]);
    expect(order).toEqual([id(104), id(102), id(103), id(101)]);
  });

  it("no proposals renders nothing; loading shows two skeletons; an error says so with Try again", async () => {
    expect(wrap(client([]), <MyProposals />)).toBe("");
    const loading = wrap(client(), <MyProposals />);
    expect(count(loading, 'data-slot="skeleton"')).toBe(2);
    expect(loading).toContain("h-14");

    const qc = client();
    await qc.prefetchQuery({
      queryKey: proposalKeys.mine,
      queryFn: () => Promise.reject(new ApiRequestError(500, "boom", "boom")),
    });
    const html = wrap(qc, <MyProposals />);
    expect(html).toContain("Couldn&#x27;t load your proposals.");
    expect(html).toContain("Try again");
  });

  it("the row of a new proposal is marked for focus", () => {
    const other = proposal(2, { createdAt: day(8) });
    const html = wrap(client([waiting, other]), <MyProposals focusId={waiting.id} />);
    expect(rowOf(html, waiting.id)).toContain('data-focus="true"');
    expect(rowOf(html, other.id)).not.toContain("data-focus");
  });
});
