import {
  type ConnectorProposalAdminList,
  type ConnectorProposalAdminView,
  type McpServerList,
  PROPOSAL_TEST_FAILURES,
  type ProposalTestFailure,
} from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type * as ButtonModule from "@/components/ui/button";
import type * as DialogModule from "@/components/ui/dialog";
import type * as InputModule from "@/components/ui/input";
import type * as SheetModule from "@/components/ui/sheet";
import type * as TextareaModule from "@/components/ui/textarea";
import type * as ApiModule from "@/lib/api";
import { ApiRequestError, api } from "@/lib/api";
import { mcpKeys } from "@/lib/mcp-queries";
import { type ProposalTestRecord, proposalKeys, proposalQueries } from "@/lib/proposal-queries";
import { ProposalReviewSheet, RejectProposalDialog, rejectBody } from "./proposal-review-sheet";
import { discoveryChipOf } from "./proposal-row";
import {
  approveGate,
  initialProposalForm,
  PROPOSAL_TEST_SENTENCES,
  ProposalTestPanel,
  settingsKeyOf,
} from "./proposal-test-panel";
import { ProposalsTab } from "./proposals-tab";

/**
 * Connector proposals for admins (07.26 D-27, D-28, D-47; UI-SPEC § 7.3, § 7.4), rendered to static markup in node (the
 * web project's component tests): the sheet and the dialog render in place, and buttons, inputs and textareas are
 * recorded with their props by test id so a test runs what pressing one runs, against a real query client and a
 * mocked `@/lib/api`. Focus moves and the real press are the e2e's.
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
  usePathname: () => "/settings/mcp-servers",
  useSearchParams: () => new URLSearchParams(""),
}));
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
vi.mock("@/components/ui/button", async (importOriginal) => {
  const actual = await importOriginal<typeof ButtonModule>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Button: (props: Parameters<typeof actual.Button>[0]) => {
      record(props as Recorded);
      return createElement(actual.Button, props);
    },
  };
});
vi.mock("@/components/ui/input", async (importOriginal) => {
  const actual = await importOriginal<typeof InputModule>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Input: (props: Parameters<typeof actual.Input>[0]) => {
      record(props as Recorded);
      return createElement(actual.Input, props);
    },
  };
});
vi.mock("@/components/ui/textarea", async (importOriginal) => {
  const actual = await importOriginal<typeof TextareaModule>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Textarea: (props: Parameters<typeof actual.Textarea>[0]) => {
      record(props as Recorded);
      return createElement(actual.Textarea, props);
    },
  };
});
// The dialog and the sheet in place (their portals render nothing on a server).
vi.mock("@/components/ui/dialog", async (importOriginal) => {
  const actual = await importOriginal<typeof DialogModule>();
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
vi.mock("@/components/ui/sheet", async (importOriginal) => {
  const { createElement } = await import("react");
  return {
    ...(await importOriginal<typeof SheetModule>()),
    Sheet: ({ open, children }: { open: boolean; children: ReactNode }) =>
      open ? createElement("div", { "data-sheet-open": "true" }, children) : null,
    SheetContent: ({ children, ...p }: Record<string, unknown> & { children: ReactNode }) =>
      createElement(
        "div",
        { role: "dialog", "data-testid": p["data-testid"], className: p.className as string },
        children,
      ),
    SheetTitle: ({ children }: { children: ReactNode }) => createElement("h2", null, children),
    SheetDescription: ({ children }: { children: ReactNode }) => createElement("p", null, children),
  };
});

/** 12:00 in Madrid on Friday 11 December 2026. */
const NOW = new Date("2026-12-11T11:00:00.000Z").getTime();
const id = (n: number) => `7a1e2b3c-4d5e-4f60-8a71-${n.toString(16).padStart(12, "0")}`;
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
const ANA = { id: id(1), name: "Ana García" };
const SAM = { id: id(2), name: "Sam" };
const LUIS = { id: id(3), name: "Luis" };

function proposal(n: number, over: Partial<ConnectorProposalAdminView> = {}): ConnectorProposalAdminView {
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
    createdAt: at(-120),
    decidedAt: null,
    expiresAt: at(30 * 24 * 60),
    proposer: ANA,
    decidedBy: null,
    approvalRequestId: id(60),
    ...over,
  };
}

/** The pending list Sam sees: Ana's Holded from her chat with Nova and a URL-only one from Settings. */
const holded = proposal(1);
const urlOnly = proposal(2, {
  url: "https://tools.example.com/mcp",
  host: "tools.example.com",
  source: "url",
  directoryId: null,
  note: null,
  conversationId: null,
  agentId: null,
  agentName: null,
  authHint: { kind: "none", tools: 14 },
});

function list(proposals: ConnectorProposalAdminView[]): ConnectorProposalAdminList {
  return { proposals, pendingCount: proposals.filter((p) => p.status === "pending").length };
}

const OAUTH: NonNullable<McpServerList["oauth"]> = {
  redirectUri: "https://ocw.example.com/api/v1/connectors/oauth/callback",
  clientMetadataUrl: "https://ocw.example.com/api/v1/connectors/oauth/client-metadata.json",
  oauthAvailable: true,
};

function client(): QueryClient {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  qc.setQueryData<McpServerList>(mcpKeys.servers, {
    servers: [],
    sandbox: { available: false, servers: [] },
    oauth: OAUTH,
  });
  return qc;
}

const wrap = (qc: QueryClient, node: ReactNode) =>
  renderToStaticMarkup(<QueryClientProvider client={qc}>{node}</QueryClientProvider>);

/** The control recorded under `key`, failing the test when it never rendered. */
function control(key: string): Recorded {
  const props = h.controls.get(key);
  if (!props) throw new Error(`no control recorded as ${key}`);
  return props;
}

/** One test id's element, from its opening tag to the end of its markup. */
const elementOf = (html: string, testId: string, close = "</button>") => {
  const start = html.lastIndexOf("<", html.indexOf(`data-testid="${testId}"`));
  return html.slice(start, html.indexOf(close, start) + close.length);
};

const count = (html: string, needle: string) => html.split(needle).length - 1;

function renderSheet(p: ConnectorProposalAdminView | null, qc = client(), more: Partial<SheetProps> = {}) {
  if (p) qc.setQueryData(proposalKeys.one(p.id), p);
  const props: SheetProps = {
    proposalId: p?.id ?? id(999),
    onOpenChange: vi.fn(),
    onDecided: vi.fn(),
    ...more,
  };
  return { html: wrap(qc, <ProposalReviewSheet {...props} />), props, qc };
}
type SheetProps = Parameters<typeof ProposalReviewSheet>[0];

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
  // Nothing loads unless a test says so: a fetch never answers.
  vi.mocked(api.get).mockReturnValue(new Promise(() => {}));
});
afterEach(() => {
  vi.mocked(toast).mockReset();
  vi.mocked(toast.success).mockReset();
  vi.mocked(toast.error).mockReset();
  for (const fn of [api.get, api.post, api.put, api.del, api.patch]) vi.mocked(fn).mockReset();
});

// ---------------------------------------------------------------- queries (§ 3.8)

describe("proposal queries", () => {
  it("keys are the § 3.8 literals", () => {
    expect(proposalKeys.list("pending")).toEqual(["connector-proposals", "pending"]);
    expect(proposalKeys.one(id(7))).toEqual(["connector-proposal", id(7)]);
    expect(proposalKeys.mine).toEqual(["my-connector-proposals"]);
  });

  it("useConnectorProposals('pending') reads /connector-proposals?status=pending; 'all' sends no status", async () => {
    const qc = client();
    vi.mocked(api.get).mockResolvedValue(list([]));
    await qc.fetchQuery(proposalQueries.list("pending"));
    expect(api.get).toHaveBeenLastCalledWith(
      "/api/v1/connector-proposals?status=pending",
      expect.objectContaining({ schema: expect.anything() }),
    );
    // The Decided group reads every proposal of the last 30 days (the route's answer without a status).
    await qc.fetchQuery(proposalQueries.list("all"));
    expect(api.get).toHaveBeenLastCalledWith("/api/v1/connector-proposals", expect.anything());
    vi.mocked(api.get).mockResolvedValue(holded);
    await qc.fetchQuery(proposalQueries.one(holded.id));
    expect(api.get).toHaveBeenLastCalledWith(`/api/v1/connector-proposals/${holded.id}`, expect.anything());
    vi.mocked(api.get).mockResolvedValue({ proposals: [] });
    await qc.fetchQuery(proposalQueries.mine());
    expect(api.get).toHaveBeenLastCalledWith("/api/v1/me/connector-proposals", expect.anything());
  });
});

// ---------------------------------------------------------------- the tab (§ 7.3)

describe("ProposalsTab", () => {
  function renderTab(pending: ConnectorProposalAdminView[], all = pending, qc = client()) {
    qc.setQueryData(proposalKeys.list("pending"), list(pending));
    qc.setQueryData(proposalKeys.list("all"), list(all));
    const onReview = vi.fn();
    return { html: wrap(qc, <ProposalsTab onReview={onReview} />), onReview };
  }

  it("lists each pending proposal with proposer, age, host, source badge, discovery chip and note as text", () => {
    const { html, onReview } = renderTab([holded, urlOnly]);
    expect(count(html, 'data-testid="proposal-row"')).toBe(2);
    expect(count(html, 'data-status="pending"')).toBe(2);
    expect(html).toContain("Ana García");
    expect(html).toContain("2 hours ago");
    expect(html).toMatch(/<span class="[^"]*font-mono[^"]*"[^>]*>mcp\.holded\.com<\/span>/);
    expect(html).toContain("Checked by Tandem");
    expect(html).toContain("From a URL");
    expect(html).toContain("Sign-in · app.holded.com");
    expect(html).toContain("No sign-in · 14 tools");
    // The note is text, never markup.
    expect(html).toContain("&lt;b&gt;We send&lt;/b&gt; invoices");
    expect(html).not.toContain("<b>We send</b>");
    const review = elementOf(html, "proposal-review");
    expect(review).toContain("Review");
    expect(review).toContain("max-lg:h-11");
    (control("proposal-review").onClick as () => void)();
    expect(onReview).toHaveBeenCalledWith(urlOnly.id);
  });

  it("a registry proposal reads Not reviewed; the discovery chip says what Tandem saw", () => {
    const registry = proposal(3, {
      source: "registry",
      directoryId: null,
      registryName: "io.github.acme/holded-mcp",
      registryVersion: "1.2.0",
    });
    expect(renderTab([registry]).html).toContain("Not reviewed");
    expect(discoveryChipOf(holded)).toEqual({ label: "Sign-in · app.holded.com", checking: false });
    expect(discoveryChipOf(urlOnly)).toEqual({ label: "No sign-in · 14 tools", checking: false });
    expect(discoveryChipOf(proposal(4, { authHint: { kind: "unreachable" } }))).toEqual({
      label: "Couldn't check it",
      checking: false,
    });
    expect(discoveryChipOf(proposal(5, { authHint: null }))).toEqual({ label: "Checking…", checking: true });
    expect(discoveryChipOf(proposal(6, { authHint: { kind: "none", tools: 1 } })).label).toBe(
      "No sign-in · 1 tool",
    );
  });

  it("decided proposals sit under Decided as muted rows with no actions", () => {
    const decided = [
      proposal(10, {
        host: "mcp.notion.com",
        status: "approved",
        decidedBy: LUIS,
        decidedAt: "2026-12-03T12:00:00.000Z",
        serverId: id(70),
      }),
      proposal(11, {
        host: "mcp.linear.app",
        status: "rejected",
        decidedBy: SAM,
        decidedAt: "2026-12-04T12:00:00.000Z",
      }),
      proposal(12, { host: "mcp.old.dev", status: "expired", decidedAt: "2026-12-05T12:00:00.000Z" }),
      proposal(13, { host: "mcp.gone.dev", status: "withdrawn", decidedAt: "2026-12-06T12:00:00.000Z" }),
    ];
    const { html } = renderTab([holded], [holded, ...decided]);
    expect(html).toContain(">Decided<");
    expect(html).toContain("Approved by Luis · 3 Dec");
    expect(html).toContain("Rejected by Sam · 4 Dec");
    expect(html).toContain("Expired · 5 Dec");
    expect(html).toContain("Withdrawn · 6 Dec");
    expect(html).toContain("mcp.notion.com");
    // The approved host opens its server: a 44 px tall target below 1024 (07.26-38's 390 review).
    const serverLink = html.match(/<a [^>]*>mcp\.notion\.com<\/a>/)?.[0] ?? "";
    expect(serverLink).toContain("max-lg:min-h-11");
    expect(serverLink).toContain("max-lg:inline-flex");
    // Only the pending row has a Review button.
    expect(count(html, 'data-testid="proposal-review"')).toBe(1);
    expect(count(html, 'data-testid="proposal-row"')).toBe(1);
  });

  it("no proposals at all reads No proposals", () => {
    const { html } = renderTab([]);
    expect(html).toContain('data-testid="proposals-empty"');
    expect(html).toContain("No proposals");
    expect(html).toContain("When members propose a connector, it shows up here.");
  });

  it("loading shows three skeleton rows; an error says so with Try again", async () => {
    const loading = wrap(client(), <ProposalsTab onReview={() => {}} />);
    expect(count(loading, 'data-slot="skeleton"')).toBe(3);

    const qc = client();
    await qc.prefetchQuery({
      queryKey: proposalKeys.list("pending"),
      queryFn: () => Promise.reject(new ApiRequestError(500, "boom", "boom")),
    });
    const html = wrap(qc, <ProposalsTab onReview={() => {}} />);
    expect(html).toContain("Couldn&#x27;t load proposals.");
    expect(html).toContain("Try again");
  });
});

// ---------------------------------------------------------------- the review sheet (§ 7.4)

describe("ProposalReviewSheet: reading a proposal", () => {
  it("shows the pinned URL read-only, source, hint, AuthModeCards", () => {
    const { html } = renderSheet(holded);
    expect(html).toContain('data-testid="proposal-sheet"');
    // The Reject dialog opened over it is nested: the sheet dims under it (07.26-38's 1440 review).
    expect(elementOf(html, "proposal-sheet")).toContain("data-nested-dialog-open:after:opacity-100");
    expect(html).toContain("Review proposal");
    expect(html).toContain("mcp.holded.com");
    expect(html).toContain("Ana García proposed it 2 hours ago · from a chat with Nova");
    expect(html).toContain("&lt;b&gt;We send&lt;/b&gt; invoices");
    const url = control("proposal-url");
    expect(url.readOnly).toBe(true);
    expect(url.value).toBe("https://mcp.holded.com/mcp");
    expect(String(url.className)).toContain("font-mono");
    const pinnedId = String(url["aria-describedby"]);
    expect(html).toContain(`id="${pinnedId}"`);
    expect(html).toContain("Pinned. To use another address, add the server yourself.");
    expect(html).toContain("Checked by Tandem");
    expect(html).toContain("What Tandem saw when it was proposed (from the server, not verified)");
    expect(html).toContain("Asks for sign-in at app.holded.com (OAuth).");
    expect(control("proposal-name").value).toBe("Holded");
    // Streamable HTTP and SSE only: no sandboxed stdio for a remote URL.
    expect(html).toContain("Streamable HTTP");
    expect(html).toContain("SSE (legacy)");
    expect(html).not.toContain("Sandboxed stdio");
    // An OAuth hint preselects Member sign-in, with the mode's explanation.
    expect(html).toContain('data-testid="mcp-auth-modes"');
    expect(elementOf(html, "mcp-auth-mode-per_member_oauth", "</label>")).toContain('checked=""');
    expect(html).toContain("Each member connects in Settings › Connections.");
  });

  it("a none hint preselects Organization headers with no rows; a URL proposal reads from Settings", () => {
    const { html } = renderSheet(urlOnly);
    expect(html).toContain("Ana García proposed it 2 hours ago · from Settings");
    expect(html).toContain("From a URL");
    expect(html).toContain("Answers without sign-in and lists 14 tools.");
    expect(elementOf(html, "mcp-auth-mode-org_secret", "</label>")).toContain('checked=""');
    expect(html).toContain("No headers. Add one for an API key or a bearer token.");
    expect(control("proposal-name").value).toBe("tools.example.com");
  });

  it("a registry proposal shows Not reviewed with its name in mono and the version, as text", () => {
    const { html } = renderSheet(
      proposal(3, {
        source: "registry",
        directoryId: null,
        registryName: "io.github.acme/holded-mcp",
        registryVersion: "1.2.0",
        authHint: { kind: "unreachable" },
      }),
    );
    expect(html).toContain("Not reviewed");
    expect(html).toContain("io.github.acme/holded-mcp");
    expect(html).toContain("1.2.0");
    expect(html).toContain("Couldn&#x27;t reach it when it was proposed.");
    expect(control("proposal-name").value).toBe("Holded");
  });

  it("a proposal still being checked says so", () => {
    expect(renderSheet(proposal(4, { authHint: null })).html).toContain("Still checking…");
  });

  it("loading shows skeleton blocks; an error says so with Try again", async () => {
    const loading = renderSheet(null).html;
    expect(loading).toContain('data-testid="proposal-sheet"');
    expect(loading).toContain('data-slot="skeleton"');

    const qc = client();
    await qc.prefetchQuery({
      queryKey: proposalKeys.one(id(999)),
      queryFn: () => Promise.reject(new ApiRequestError(500, "boom", "boom")),
    });
    const html = wrap(
      qc,
      <ProposalReviewSheet proposalId={id(999)} onOpenChange={() => {}} onDecided={() => {}} />,
    );
    expect(html).toContain("Couldn&#x27;t load this proposal.");
    expect(html).toContain("Try again");
  });

  it("renders nothing while closed", () => {
    expect(
      wrap(client(), <ProposalReviewSheet proposalId={null} onOpenChange={() => {}} onDecided={() => {}} />),
    ).toBe("");
  });
});

describe("ProposalReviewSheet: decided (read-only)", () => {
  it("an approved proposal: fields disabled, Approved by Sam with Open server, no Approve or Reject", () => {
    const { html } = renderSheet(
      proposal(20, {
        status: "approved",
        decidedBy: SAM,
        decidedAt: "2026-12-10T12:00:00.000Z",
        serverId: id(70),
      }),
    );
    expect(html).toContain("Approved by Sam · 10 Dec");
    expect(html).toContain("Open server");
    expect(html).toMatch(/<fieldset[^>]*disabled=""/);
    expect(html).not.toContain('data-testid="proposal-approve"');
    expect(html).not.toContain('data-testid="proposal-reject"');
    expect(html).not.toContain('data-testid="proposal-test"');
  });

  it("a rejected proposal: Rejected by Sam with the reason as plain text", () => {
    const { html } = renderSheet(
      proposal(21, {
        status: "rejected",
        decidedBy: SAM,
        decidedAt: "2026-12-10T12:00:00.000Z",
        reason: "<script>x</script> We use another tool.",
      }),
    );
    expect(html).toContain("Rejected by Sam · 10 Dec");
    expect(html).toContain("&lt;script&gt;x&lt;/script&gt; We use another tool.");
    expect(html).not.toContain("<script>");
  });
});

describe("ProposalReviewSheet: Reject optional reason", () => {
  it("pressing Reject opens the dialog, and nothing is sent", () => {
    renderSheet(holded);
    expect(control("proposal-reject").variant).toBe("outline");
    (control("proposal-reject").onClick as () => void)();
    expect(api.post).not.toHaveBeenCalled();
  });

  it("the dialog asks Reject this proposal? with the optional reason (280 at most) and Reject proposal", () => {
    const html = wrap(
      client(),
      <RejectProposalDialog open proposal={holded} onOpenChange={() => {}} onRejected={() => {}} />,
    );
    expect(html).toContain('data-testid="proposal-reject-dialog"');
    expect(html).toContain("Reject this proposal?");
    expect(html).toContain("Ana García is told it wasn&#x27;t approved.");
    expect(html).toContain("Reason (optional)");
    expect(control("proposal-reject-reason").maxLength).toBe(280);
    expect(html).toContain("0/280");
    expect(html).toContain(">Cancel<");
    expect(html).toContain("Reject proposal");
  });

  it("the reason is sent only when given", () => {
    expect(rejectBody("  We use another tool. ")).toEqual({ reason: "We use another tool." });
    expect(rejectBody("   ")).toEqual({});
  });

  it("confirming posts {} for no reason, toasts and reports rejected", async () => {
    const qc = client();
    vi.mocked(api.post).mockResolvedValueOnce({});
    const onRejected = vi.fn();
    wrap(qc, <RejectProposalDialog open proposal={holded} onOpenChange={() => {}} onRejected={onRejected} />);
    (control("proposal-reject-confirm").onClick as () => void)();
    await vi.waitFor(() => expect(onRejected).toHaveBeenCalled());
    expect(api.post).toHaveBeenCalledWith(`/api/v1/connector-proposals/${holded.id}/reject`, {
      body: {},
    });
    expect(vi.mocked(toast.success)).toHaveBeenCalledWith("Proposal rejected. Ana García was told.");
  });

  it("the sheet reports rejected and closes when the dialog rejects", async () => {
    const { props, qc } = renderSheet(holded);
    vi.mocked(api.post).mockResolvedValueOnce({});
    h.controls.clear();
    // The sheet's own dialog, opened: render the dialog it hands its callback to.
    wrap(
      qc,
      <RejectProposalDialog
        open
        proposal={holded}
        onOpenChange={() => {}}
        onRejected={() => props.onDecided("rejected")}
      />,
    );
    (control("proposal-reject-confirm").onClick as () => void)();
    await vi.waitFor(() => expect(props.onDecided).toHaveBeenCalledWith("rejected"));
  });

  it("offline says the offline sentence", async () => {
    vi.mocked(api.post).mockRejectedValueOnce(new ApiRequestError(0, "network_error", "Can't reach"));
    wrap(
      client(),
      <RejectProposalDialog open proposal={holded} onOpenChange={() => {}} onRejected={() => {}} />,
    );
    (control("proposal-reject-confirm").onClick as () => void)();
    await vi.waitFor(() =>
      expect(vi.mocked(toast.error)).toHaveBeenCalledWith(
        "You're offline. Try again when you're back online.",
      ),
    );
  });
});

// ---------------------------------------------------------------- the test and Approve (D-28, U-15)

const KEY_A = settingsKeyOf(initialProposalForm(urlOnly));
const TEST_ID = "A".repeat(43);

function passing(minutesLeft = 15, key = KEY_A): ProposalTestRecord {
  return {
    answer: {
      testId: TEST_ID,
      expiresAt: at(minutesLeft),
      result: {
        kind: "tools",
        ok: true,
        toolCount: 2,
        tools: [
          { name: "list_invoices", description: "<i>Lists</i> invoices", readOnly: true, destructive: false },
          { name: "create_invoice", description: null, readOnly: false, destructive: false },
        ],
      },
    },
    key,
    testedAt: at(minutesLeft - 15),
  };
}

function failing(failure: ProposalTestFailure, key = KEY_A): ProposalTestRecord {
  return {
    answer: { testId: null, expiresAt: null, result: { kind: "failed", ok: false, failure } },
    key,
    testedAt: at(0),
  };
}

const clock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" });

describe("approveGate: Approve disabled until a fresh passing test with the reason sentence", () => {
  it("no test: run one first", () => {
    expect(approveGate(null, KEY_A, NOW)).toEqual({
      enabled: false,
      reason: "Run a test with these settings first.",
      changed: false,
      expired: false,
    });
  });

  it("a passing test of these settings, not expired: open", () => {
    expect(approveGate(passing(), KEY_A, NOW)).toEqual({
      enabled: true,
      reason: null,
      changed: false,
      expired: false,
    });
  });

  it("other settings than the tested ones: closed, changed", () => {
    const form = initialProposalForm(urlOnly);
    const other = [
      { ...form, transport: "sse" as const },
      { ...form, authMode: "per_member_secret" as const },
      { ...form, headers: [{ key: 1, name: "Authorization", value: "Bearer a" }] },
    ];
    for (const f of other) {
      const gate = approveGate(passing(), settingsKeyOf(f), NOW);
      expect(gate.enabled).toBe(false);
      expect(gate.changed).toBe(true);
      expect(gate.reason).toBe("Run a test with these settings first.");
    }
    // A header value is a setting too, and never part of the key's text.
    const a = settingsKeyOf({ ...form, headers: [{ key: 1, name: "Authorization", value: "Bearer a" }] });
    const b = settingsKeyOf({ ...form, headers: [{ key: 1, name: "Authorization", value: "Bearer b" }] });
    expect(a).not.toBe(b);
    expect(a).not.toContain("Bearer");
  });

  it("a renamed server keeps the gate open: the name is not a setting", () => {
    const renamed = { ...initialProposalForm(urlOnly), name: "Tools" };
    expect(settingsKeyOf(renamed)).toBe(KEY_A);
    expect(approveGate(passing(), settingsKeyOf(renamed), NOW).enabled).toBe(true);
  });

  it("past its expiry: closed, the test expired", () => {
    expect(approveGate(passing(0), KEY_A, NOW)).toEqual({
      enabled: false,
      reason: "The test expired. Test again.",
      changed: false,
      expired: true,
    });
  });

  it("a failed test: closed, run a test first", () => {
    expect(approveGate(failing("unreachable"), KEY_A, NOW)).toEqual({
      enabled: false,
      reason: "Run a test with these settings first.",
      changed: false,
      expired: false,
    });
  });
});

describe("ProposalTestPanel", () => {
  const form = initialProposalForm(urlOnly);

  it("failed test sentence: each closed code renders its sentence", () => {
    for (const code of PROPOSAL_TEST_FAILURES) {
      const html = wrap(
        client(),
        <ProposalTestPanel proposalId={urlOnly.id} form={form} test={failing(code)} onTest={() => {}} />,
      );
      expect(html).toContain(PROPOSAL_TEST_SENTENCES[code].replaceAll("'", "&#x27;"));
    }
    expect(PROPOSAL_TEST_SENTENCES).toEqual({
      signin_required: "The server asked for sign-in. Choose a sign-in mode.",
      headers_refused: "The server refused these headers.",
      unreachable: "Couldn't reach the server.",
      not_mcp: "The server didn't answer like an MCP server.",
      timeout: "The test took too long.",
    });
  });

  it("a pass reads Connected with the tools as plain text and the freshness line", () => {
    const html = wrap(
      client(),
      <ProposalTestPanel proposalId={urlOnly.id} form={form} test={passing()} onTest={() => {}} />,
    );
    expect(html).toContain("Connected · 2 tools");
    expect(html).toContain("list_invoices");
    expect(html).toContain("&lt;i&gt;Lists&lt;/i&gt; invoices");
    expect(html).toContain('role="status"');
    const fresh = elementOf(html, "proposal-test-fresh", "</p>");
    expect(fresh).toContain(
      `Tested ${clock.format(new Date(at(0)))} · valid until ${clock.format(new Date(at(15)))}`,
    );
    expect(fresh).toContain("tabular-nums");
  });

  it("changed settings hide the result and say so; an expired test says so", () => {
    const changed = wrap(
      client(),
      <ProposalTestPanel
        proposalId={urlOnly.id}
        form={{ ...form, transport: "sse" }}
        test={passing()}
        onTest={() => {}}
      />,
    );
    expect(changed).toContain("Settings changed. Test again before approving.");
    expect(changed).not.toContain("Connected · 2 tools");
    const expired = wrap(
      client(),
      <ProposalTestPanel proposalId={urlOnly.id} form={form} test={passing(0)} onTest={() => {}} />,
    );
    expect(expired).toContain("The test expired. Test again.");
    expect(expired).not.toContain('data-testid="proposal-test-fresh"');
  });

  it("an OAuth sign-in check shows the existing step list", () => {
    const html = wrap(
      client(),
      <ProposalTestPanel
        proposalId={holded.id}
        form={initialProposalForm(holded)}
        test={{
          answer: {
            testId: null,
            expiresAt: null,
            result: {
              kind: "signin",
              ok: false,
              failure: "discovery_failed",
              steps: [
                { step: "public_url", status: "ok" },
                { step: "discovery", status: "failed" },
              ],
            },
          },
          key: settingsKeyOf(initialProposalForm(holded)),
          testedAt: at(0),
        }}
        onTest={() => {}}
      />,
    );
    expect(html).toContain('data-testid="mcp-auth-test-result"');
    expect(html).toContain('data-step="discovery"');
  });
});

describe("ProposalReviewSheet: Test and Approve", () => {
  const holdedOpen = proposal(30, { authHint: { kind: "none", tools: 14 } });

  it("Test explains itself; Approve is aria-disabled and described by its reason until a passing test", () => {
    const { html } = renderSheet(holdedOpen);
    const test = elementOf(html, "proposal-test");
    expect(test).toContain(">Test<");
    expect(test).toContain("lucide-stethoscope");
    expect(html).toContain("Tests the address with these settings. Nothing is saved.");
    const approve = control("proposal-approve");
    expect(approve["aria-disabled"]).toBe(true);
    const reasonId = String(approve["aria-describedby"]);
    expect(html).toMatch(new RegExp(`id="${reasonId}"[^>]*>Run a test with these settings first.<`));
    (approve.onClick as () => void)();
    expect(api.post).not.toHaveBeenCalled();
  });

  it("Test posts the settings; a pass opens Approve, which posts the test id and needs no confirmation", async () => {
    const { qc, props } = renderSheet(holdedOpen);
    const answer = passing(15, settingsKeyOf(initialProposalForm(holdedOpen))).answer;
    vi.mocked(api.post).mockResolvedValueOnce(answer);
    (control("proposal-test").onClick as () => void)();
    await vi.waitFor(() =>
      expect(qc.getQueryData(proposalKeys.test(holdedOpen.id))).toMatchObject({ answer }),
    );
    expect(api.post).toHaveBeenCalledWith(`/api/v1/connector-proposals/${holdedOpen.id}/test`, {
      body: { name: "Holded", transport: "streamable-http", authMode: "org_secret", settings: {} },
      schema: expect.anything(),
    });

    h.controls.clear();
    const html = wrap(qc, <ProposalReviewSheet {...props} />);
    expect(html).toContain('data-testid="proposal-test-fresh"');
    const approve = control("proposal-approve");
    expect(approve["aria-disabled"]).toBe(false);
    vi.mocked(api.post).mockResolvedValueOnce({ id: id(70) });
    (approve.onClick as () => void)();
    await vi.waitFor(() => expect(props.onDecided).toHaveBeenCalledWith("approved"));
    expect(api.post).toHaveBeenLastCalledWith(`/api/v1/connector-proposals/${holdedOpen.id}/approve`, {
      body: {
        testId: TEST_ID,
        audience: { kind: "user", userId: ANA.id },
        name: "Holded",
        transport: "streamable-http",
        authMode: "org_secret",
        settings: {},
      },
      schema: expect.anything(),
    });
    expect(vi.mocked(toast.success)).toHaveBeenCalledWith("Holded added. Ana García was told.");
    expect(h.dialog).toBeNull();
    // Used: the next approval needs a new test.
    expect(qc.getQueryData(proposalKeys.test(holdedOpen.id))).toBeNull();
  });

  it("a stale test id forgets the test; already decided reads the proposal again", async () => {
    const qc = client();
    const key = settingsKeyOf(initialProposalForm(holdedOpen));
    qc.setQueryData(proposalKeys.test(holdedOpen.id), passing(15, key));
    const { props } = renderSheet(holdedOpen, qc);
    vi.mocked(api.post).mockRejectedValueOnce(new ApiRequestError(409, "test_stale", "stale"));
    (control("proposal-approve").onClick as () => void)();
    await vi.waitFor(() => expect(qc.getQueryData(proposalKeys.test(holdedOpen.id))).toBeNull());
    expect(props.onDecided).not.toHaveBeenCalled();

    qc.setQueryData(proposalKeys.test(holdedOpen.id), passing(15, key));
    h.controls.clear();
    wrap(qc, <ProposalReviewSheet {...props} />);
    vi.mocked(api.post).mockRejectedValueOnce(new ApiRequestError(409, "already_decided", "decided"));
    vi.mocked(api.get).mockResolvedValue({ ...holdedOpen, status: "approved", decidedBy: LUIS });
    (control("proposal-approve").onClick as () => void)();
    await vi.waitFor(() =>
      expect(api.get).toHaveBeenCalledWith(`/api/v1/connector-proposals/${holdedOpen.id}`, expect.anything()),
    );
    expect(props.onDecided).not.toHaveBeenCalled();
  });

  it("offline says the offline sentence", async () => {
    const qc = client();
    qc.setQueryData(
      proposalKeys.test(holdedOpen.id),
      passing(15, settingsKeyOf(initialProposalForm(holdedOpen))),
    );
    renderSheet(holdedOpen, qc);
    vi.mocked(api.post).mockRejectedValueOnce(new ApiRequestError(0, "network_error", "Can't reach"));
    (control("proposal-approve").onClick as () => void)();
    await vi.waitFor(() =>
      expect(vi.mocked(toast.error)).toHaveBeenCalledWith(
        "You're offline. Try again when you're back online.",
      ),
    );
  });
});
