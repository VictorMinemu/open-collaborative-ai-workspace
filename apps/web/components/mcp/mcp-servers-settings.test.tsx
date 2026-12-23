import type { ConnectorProposalAdminList, McpServerList, MeResponse } from "@ocw/contracts";
import { McpServer } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { approvalPolicyKeys } from "@/lib/approval-policy-queries";
import { mcpKeys } from "@/lib/mcp-queries";
import { proposalKeys } from "@/lib/proposal-queries";
import { queryKeys } from "@/lib/queries";
import { McpServersSettings, mcpSearchWith, mcpTabOf } from "./mcp-servers-settings";

/**
 * Settings › MCP servers › Servers / Proposals (07.26 D-28, U-20, R16; UI-SPEC § 7.3), rendered to static markup in
 * node: plan 21's `ProposalsTab` and `ProposalReviewSheet` are recorded with their props, the tabs root is recorded so a
 * test runs what choosing a tab runs, and the URL is the mocked `next/navigation`'s search string.
 */

type Recorded = Record<string, unknown>;

const h = vi.hoisted(() => ({
  search: "",
  permissions: new Set<string>(),
  replace: vi.fn(),
  proposalsTab: null as Record<string, unknown> | null,
  sheet: null as Record<string, unknown> | null,
  tabs: null as Record<string, unknown> | null,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: h.replace, prefetch: vi.fn() }),
  usePathname: () => "/settings/mcp-servers",
  useSearchParams: () => new URLSearchParams(h.search),
}));
vi.mock("@/lib/permissions", () => ({
  useCan: (p: string) => h.permissions.has(p),
  usePermissions: () => ({ isPending: false, data: { permissions: [...h.permissions] } }),
}));
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
vi.mock("./proposals-tab", async () => {
  const { createElement } = await import("react");
  return {
    ProposalsTab: (props: Recorded) => {
      h.proposalsTab = props;
      return createElement("div", { "data-testid": "recorded-proposals-tab" });
    },
  };
});
vi.mock("./proposal-review-sheet", async () => {
  const { createElement } = await import("react");
  return {
    ProposalReviewSheet: (props: Recorded) => {
      h.sheet = props;
      return createElement("div", {
        "data-testid": "recorded-review-sheet",
        "data-proposal": (props.proposalId as string | null) ?? "",
      });
    },
  };
});
vi.mock("@/components/ui/tabs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/tabs")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Tabs: (props: Parameters<typeof actual.Tabs>[0]) => {
      h.tabs = props as Recorded;
      return createElement(actual.Tabs, props);
    },
  };
});

const P = (n: number) => `7a1e2b3c-4d5e-4f60-8a71-${n.toString(16).padStart(12, "0")}`;

function client(pending: number): QueryClient {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  qc.setQueryData(queryKeys.me, { user: { id: P(900) } } as unknown as MeResponse);
  qc.setQueryData(mcpKeys.servers, {
    servers: [],
    sandbox: { available: false, servers: [] },
    oauth: { oauthAvailable: false },
  } as unknown as McpServerList);
  qc.setQueryData(proposalKeys.list("pending"), {
    proposals: Array.from({ length: pending }, (_, i) => ({ id: P(i + 1), status: "pending" })),
  } as unknown as ConnectorProposalAdminList);
  return qc;
}

function render(search: string, opts: { pending?: number; qc?: QueryClient } = {}): string {
  h.search = search;
  return renderToStaticMarkup(
    <QueryClientProvider client={opts.qc ?? client(opts.pending ?? 0)}>
      <McpServersSettings />
    </QueryClientProvider>,
  );
}

/** A recorded prop (a callback the component passed), failing the test when the component never rendered. */
function prop<T>(recorded: Record<string, unknown> | null, key: string): T {
  if (!recorded || !(key in recorded)) throw new Error(`nothing recorded as ${key}`);
  return recorded[key] as T;
}

/** One test id's element, from its opening tag to the end of its markup. */
const elementOf = (html: string, testId: string, close = "</button>") => {
  const start = html.lastIndexOf("<", html.indexOf(`data-testid="${testId}"`));
  return html.slice(start, html.indexOf(close, start) + close.length);
};

const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

beforeEach(() => {
  h.permissions = new Set(["mcp.manage"]);
  h.proposalsTab = null;
  h.sheet = null;
  h.tabs = null;
  h.replace.mockReset();
});
afterEach(() => {
  h.search = "";
  for (const fn of [api.get, api.post, api.put, api.del, api.patch]) vi.mocked(fn).mockReset();
});

it("labels API definitions and omits MCP-only actions", () => {
  const qc = client(0);
  qc.setQueryData(mcpKeys.servers, {
    ...qc.getQueryData<McpServerList>(mcpKeys.servers),
    servers: [
      {
        id: P(7),
        name: "Items",
        safeName: "m0123abcd",
        status: "ready",
        transport: "http-api",
        authMode: "per_member_secret",
        orgEnabled: true,
        headers: [],
        tools: [],
        oauthClients: [],
        memberConnections: 0,
      },
    ],
  });
  const html = render("", { qc });
  expect(html).toContain(">API<");
  expect(html).toContain('data-testid="mcp-edit"');
  expect(html).not.toMatch(/data-testid="mcp-(reprobe|org-connection)"/);
});

describe("mcpTabOf and mcpSearchWith", () => {
  it("only tab=proposals is the Proposals tab; anything else is Servers", () => {
    expect(mcpTabOf(new URLSearchParams("tab=proposals"))).toBe("proposals");
    expect(mcpTabOf(new URLSearchParams(""))).toBe("servers");
    expect(mcpTabOf(new URLSearchParams("tab=servers"))).toBe("servers");
    expect(mcpTabOf(new URLSearchParams("tab=nonsense"))).toBe("servers");
  });

  it("a tab change keeps every other parameter and drops proposal; switching to Servers drops it too", () => {
    expect(mcpSearchWith("connected=x&tab=proposals", { tab: "servers" })).toBe("?connected=x");
    expect(mcpSearchWith("connected=x", { tab: "proposals" })).toBe("?connected=x&tab=proposals");
    expect(mcpSearchWith(`tab=proposals&proposal=${P(1)}&server=s`, { tab: "servers" })).toBe("?server=s");
    expect(mcpSearchWith("tab=proposals", { tab: "servers" })).toBe("");
  });

  it("opening a review sets tab=proposals&proposal=<id>; closing drops proposal only", () => {
    expect(mcpSearchWith("connected=x", { proposal: P(2) })).toBe(
      `?connected=x&tab=proposals&proposal=${P(2)}`,
    );
    expect(mcpSearchWith(`tab=proposals&proposal=${P(1)}`, { proposal: P(2) })).toBe(
      `?tab=proposals&proposal=${P(2)}`,
    );
    expect(mcpSearchWith(`connected=x&tab=proposals&proposal=${P(1)}`, { proposal: null })).toBe(
      "?connected=x&tab=proposals",
    );
  });
});

describe("McpServersSettings: Servers / Proposals tabs via ?tab= (UI-SPEC § 7.3)", () => {
  it("Sam sees Servers and Proposals under the intro, the pending count on Proposals; no ?tab is Servers", () => {
    const out = render("", { pending: 2 });
    const servers = elementOf(out, "mcp-tab-servers");
    const proposals = elementOf(out, "mcp-tab-proposals");
    expect(text(servers)).toBe("Servers");
    expect(text(proposals)).toContain("Proposals");
    expect(proposals).toContain('data-testid="unread-badge"');
    expect(proposals).toContain('data-count="2"');
    expect(servers).toContain("max-lg:h-11");
    expect(out.indexOf("Agent connections")).toBeLessThan(out.indexOf('data-testid="mcp-tab-servers"'));
    expect(out).toContain('aria-label="MCP servers"');
    expect(h.tabs?.value).toBe("servers");
    // The Servers panel: the existing list state, and no proposals.
    expect(out).toContain('data-testid="mcp-empty"');
    expect(out).not.toContain('data-testid="recorded-proposals-tab"');
    expect(h.proposalsTab).toBeNull();
  });

  it("?tab=proposals shows the Proposals tab and not the server list", () => {
    const out = render("tab=proposals", { pending: 2 });
    expect(h.tabs?.value).toBe("proposals");
    expect(out).toContain('data-testid="recorded-proposals-tab"');
    expect(out).not.toContain('data-testid="mcp-empty"');
    expect(out).not.toContain('data-testid="mcp-server-list"');
    expect(typeof h.proposalsTab?.onReview).toBe("function");
  });

  it("no badge at zero pending; ?tab=nonsense is Servers", () => {
    const out = render("tab=nonsense", { pending: 0 });
    expect(elementOf(out, "mcp-tab-proposals")).not.toContain("unread-badge");
    expect(h.tabs?.value).toBe("servers");
    expect(out).toContain('data-testid="mcp-empty"');
  });

  it("choosing a tab replaces the URL, keeping the other parameters and dropping proposal", () => {
    render(`connected=x&tab=proposals&proposal=${P(1)}`, { pending: 1 });
    prop<(v: string) => void>(h.tabs, "onValueChange")("servers");
    expect(h.replace).toHaveBeenLastCalledWith("/settings/mcp-servers?connected=x", { scroll: false });
    render("", { pending: 1 });
    prop<(v: string) => void>(h.tabs, "onValueChange")("proposals");
    expect(h.replace).toHaveBeenLastCalledWith("/settings/mcp-servers?tab=proposals", { scroll: false });
  });
});

describe("McpServersSettings: ?proposal=<id> opens the review sheet (R16)", () => {
  it("the sheet gets the proposal of the URL, and null without one", () => {
    render(`tab=proposals&proposal=${P(1)}`, { pending: 1 });
    expect(h.sheet?.proposalId).toBe(P(1));
    render("tab=proposals", { pending: 1 });
    expect(h.sheet?.proposalId).toBeNull();
  });

  it("only over the Proposals tab: a proposal on the Servers tab opens nothing", () => {
    render(`proposal=${P(1)}`, { pending: 1 });
    expect(h.sheet?.proposalId ?? null).toBeNull();
  });

  it("Review replaces the URL with tab=proposals&proposal=<id>", () => {
    render("tab=proposals", { pending: 2 });
    prop<(id: string) => void>(h.proposalsTab, "onReview")(P(2));
    expect(h.replace).toHaveBeenLastCalledWith(`/settings/mcp-servers?tab=proposals&proposal=${P(2)}`, {
      scroll: false,
    });
  });

  it("closing or deciding drops proposal and keeps the tab", () => {
    const page = fakePage([P(1)]);
    render(`tab=proposals&proposal=${P(1)}`, { pending: 1 });
    prop<(open: boolean) => void>(h.sheet, "onOpenChange")(false);
    expect(h.replace).toHaveBeenLastCalledWith("/settings/mcp-servers?tab=proposals", { scroll: false });
    h.replace.mockReset();
    prop<(open: boolean) => void>(h.sheet, "onOpenChange")(true);
    expect(h.replace).not.toHaveBeenCalled();
    prop<(outcome: string) => void>(h.sheet, "onDecided")("approved");
    expect(h.replace).toHaveBeenLastCalledWith("/settings/mcp-servers?tab=proposals", { scroll: false });
    page.restore();
  });

  it("after a decision focus moves to the next row's Review once the row has left, else to the Proposals tab", () => {
    const page = fakePage([P(1), P(2), P(3)]);
    render(`tab=proposals&proposal=${P(2)}`, { pending: 3 });
    prop<(outcome: string) => void>(h.sheet, "onDecided")("rejected");
    // The sheet is still closing and the row still listed: nothing moves yet.
    page.flush();
    expect(page.focused()).toBeNull();
    page.settle(P(2));
    page.flush();
    expect(page.focused()).toBe(`review:${P(3)}`);
    page.restore();

    const last = fakePage([P(1), P(2)]);
    render(`tab=proposals&proposal=${P(2)}`, { pending: 2 });
    prop<(outcome: string) => void>(h.sheet, "onDecided")("approved");
    last.settle(P(2));
    last.flush();
    expect(last.focused()).toBe("mcp-tab-proposals");
    last.restore();
  });
});

/**
 * A stand-in for the page's DOM around a decision: the pending rows (each with its Review), the open sheet, the
 * Proposals tab and the animation frames, so a test sees where focus lands once the sheet closes and the row leaves.
 */
function fakePage(ids: string[]) {
  let rows = [...ids];
  let sheetOpen = true;
  let focused: string | null = null;
  const frames: Array<() => void> = [];
  const el = (name: string) => ({ focus: () => (focused = name) });
  const row = (id: string) => ({
    dataset: { proposal: id },
    querySelector: (sel: string) => (sel.includes("proposal-review") ? el(`review:${id}`) : null),
  });
  vi.stubGlobal("document", {
    querySelectorAll: (sel: string) => (sel.includes("proposal-row") ? rows.map(row) : []),
    querySelector: (sel: string) =>
      sel.includes("proposal-sheet")
        ? sheetOpen
          ? {}
          : null
        : sel.includes("mcp-tab-proposals")
          ? el("mcp-tab-proposals")
          : null,
  });
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => frames.push(cb));
  return {
    settle: (decided: string) => {
      sheetOpen = false;
      rows = rows.filter((r) => r !== decided);
    },
    flush: () => {
      for (const cb of frames.splice(0)) cb();
    },
    focused: () => focused,
    restore: () => vi.unstubAllGlobals(),
  };
}

describe("McpServersSettings: members never see the tabs (D-28)", () => {
  it("Ana without mcp.manage gets the admin-only note, no tab, no proposals and no proposals request", () => {
    h.permissions = new Set();
    const out = render(`tab=proposals&proposal=${P(1)}`, { pending: 2 });
    expect(out).toContain('data-testid="mcp-admin-only"');
    expect(out).not.toContain('data-testid="mcp-tab-servers"');
    expect(out).not.toContain('data-testid="mcp-tab-proposals"');
    expect(out).not.toContain('data-testid="recorded-proposals-tab"');
    expect(h.proposalsTab).toBeNull();
    expect(h.sheet).toBeNull();
    const asked = vi.mocked(api.get).mock.calls.map(([path]) => String(path));
    expect(asked.some((path) => path.includes("/connector-proposals"))).toBe(false);
  });
});

describe("MCP server summaries", () => {
  function serverPage(overrides: Partial<McpServer>, approval = false) {
    const qc = client(0);
    const server = McpServer.parse({
      id: P(1),
      name: "Docs",
      safeName: "m0123abcd",
      transport: "streamable-http",
      url: "https://docs.example/mcp",
      sandboxServer: null,
      headers: [],
      orgEnabled: true,
      personalAllowed: false,
      trustedChaining: false,
      status: "ready",
      statusDetail: null,
      probedAt: null,
      tools: [
        {
          name: "save",
          openclawName: "docs__save",
          title: null,
          description: null,
          readOnly: true,
          destructive: true,
        },
        {
          name: "read",
          openclawName: "docs__read",
          title: null,
          description: null,
          readOnly: true,
          destructive: false,
        },
      ],
      createdAt: "2026-12-01T10:00:00.000Z",
      updatedAt: "2026-12-01T10:00:00.000Z",
      ...overrides,
    });
    qc.setQueryData(mcpKeys.servers, { servers: [server], sandbox: { available: false, servers: [] } });
    if (approval) {
      qc.setQueryData(approvalPolicyKeys.access, { manageable: { organization: true } });
      qc.setQueryData(approvalPolicyKeys.page("org"), {
        policies: [{ toolPattern: "docs__save", mode: "always" }],
      });
    }
    return render("", { qc });
  }

  it("separates the account from the audience and summarizes tools that can change data", () => {
    const page = serverPage({
      authMode: "per_member_oauth",
      memberConnections: 2,
      audience: { kind: "everyone" },
    });
    const summary = text(page.split('data-testid="mcp-details"')[0] ?? "");
    expect(summary).toContain("Member sign-in");
    expect(summary).toContain("2 members connected");
    expect(summary).toContain("Everyone in the organization");
    const details = elementOf(page, "mcp-details");
    expect(details).toContain('aria-expanded="false"');
    expect(text(details)).toContain("2 tools");
    expect(text(details)).toContain("1 can change data");
    expect(page).toContain('aria-label="Check Docs"');
  });

  it("summarizes approvals without expanding a server and never implies that a shared account grants wider access", () => {
    const page = serverPage(
      {
        authMode: "org_secret",
        headers: [{ name: "Authorization", hasValue: true }],
        audience: { kind: "user", userId: P(4), name: "Ana" },
      },
      true,
    );
    expect(text(page)).toContain("Shared headers");
    expect(text(page)).toContain("Only Ana");
    expect(text(page)).not.toContain("Everyone in the organization");
    expect(elementOf(page, "mcp-details")).toContain('aria-expanded="false"');
    expect(text(elementOf(page, "mcp-details"))).toContain("1 with approval rules");
    expect(page).not.toContain('data-testid="mcp-tools"');
  });
});
