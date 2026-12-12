import type {
  AgentCard,
  AgentCardConnectorOffer,
  AgentCardConnectorSetup,
  ConnectorOfferCandidate,
  MeResponse,
} from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { permissionKeys } from "@/lib/permissions";
import { queryKeys } from "@/lib/queries";
import {
  AUTH_WORDS,
  ConnectorOfferBody,
  connectorOfferPillOf,
  initialSelection,
} from "./connector-offer-body";
import { ConnectorOfferCard, ConnectorOfferDialogs, offerDialogOf } from "./connector-offer-card";
import { ConnectorSetupCard, connectorSetupPillOf } from "./connector-setup-card";

/**
 * The connector cards (07.26 D-25, D-26, D-33, U-6, U-7; UI-SPEC § 6), rendered to static markup in node like every web
 * component test: buttons are recorded with their props by test id so a test runs what pressing one runs, against a
 * real query client and a mocked `@/lib/api`; `useState` setters are recorded so a test sees which dialog a press opens
 * (a static render never re-renders). Focus, the real press and the touch sizes are the e2e's.
 */

type Recorded = Record<string, unknown>;

const h = vi.hoisted(() => ({
  controls: new Map<string, Record<string, unknown>>(),
  /** Every value a component's `useState` setter received, in order. */
  sets: [] as unknown[],
  mcpDialog: null as Record<string, unknown> | null,
  vaultDialog: null as Record<string, unknown> | null,
  proposeDialog: null as Record<string, unknown> | null,
  setupSheet: null as Record<string, unknown> | null,
}));

const record = (props: Recorded) => {
  const testId = props["data-testid"];
  if (typeof testId === "string") h.controls.set(testId, props);
};

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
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
vi.mock("next/link", async () => {
  const { createElement } = await import("react");
  return {
    default: ({ href, children, ...rest }: { href: string; children?: ReactNode } & Recorded) =>
      createElement("a", { href, ...rest }, children),
  };
});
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
// A tooltip's popup is a portal (nothing on a server): render its words beside the trigger so a test can read them.
vi.mock("@/components/ui/tooltip", async () => {
  const { createElement, Fragment } = await import("react");
  return {
    Tooltip: ({ content, children }: { content: ReactNode; children: ReactNode }) =>
      createElement(Fragment, null, children, createElement("span", { "data-tooltip": "" }, content)),
  };
});
vi.mock("@/components/mcp/mcp-server-dialog", () => ({
  McpServerDialog: (props: Recorded) => {
    h.mcpDialog = props;
    return null;
  },
}));
vi.mock("@/components/connectors/propose-connector-dialog", () => ({
  ProposeConnectorDialog: (props: Recorded) => {
    h.proposeDialog = props;
    return null;
  },
}));
vi.mock("@/components/connectors/connector-setup-sheet", () => ({
  ConnectorSetupSheet: (props: Recorded) => {
    h.setupSheet = props;
    return null;
  },
}));
vi.mock("@/components/keychain/vault-item-dialog", () => ({
  VaultItemDialog: (props: Recorded) => {
    h.vaultDialog = props;
    return null;
  },
}));

const NOVA = "0b5f0d8e-6c1e-4d6b-9a52-0d6f1c1d2e3f";
const FINANZAS = "0b5f0d8e-6c1e-4d6b-9a52-0d6f1c1d2e40";
const HOLDED_SERVER = "7a1e2b3c-4d5e-4f60-8a71-0000000000e1";
const MESSAGE = "7a1e2b3c-4d5e-4f60-8a71-000000000101";
const ME = "7a1e2b3c-4d5e-4f60-8a71-000000000900";

const holded: ConnectorOfferCandidate = {
  source: "directory",
  name: "Holded",
  description: "Invoicing, accounting and CRM for small companies.",
  host: "mcp.holded.com",
  auth: "oauth",
  docsUrl: "https://developers.holded.com/docs/mcp",
  checked: true,
};

const lookalike = (n: number, over: Partial<ConnectorOfferCandidate> = {}): ConnectorOfferCandidate => ({
  source: "registry",
  name: `io.github.acme${n}/holded-mcp`,
  description: `Holded tools ${n}`,
  host: `holded${n}.example.com`,
  auth: "unknown",
  repository: `github.com/acme${n}/holded-mcp`,
  checked: false,
  ...over,
});

function view(over: Partial<AgentCardConnectorOffer> = {}): AgentCardConnectorOffer {
  return {
    serviceName: "Holded",
    variant: "propose",
    candidates: [holded, lookalike(1), lookalike(2), lookalike(3)],
    selectedIndex: 0,
    state: "ready",
    askerName: "Ana",
    ...over,
  };
}

const card = {
  kind: "connector_offer",
  title: "Holded isn't connected yet",
  fields: [],
  status: "info",
  actions: [],
  version: 1,
  decision: null,
  updatedAt: "2026-12-11T09:30:00.000Z",
  platformOwned: true,
} as unknown as AgentCard;

function client(permissions: string[] = []): QueryClient {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  qc.setQueryData(queryKeys.me, {
    user: { id: ME },
    organization: { id: "01a11635-d6e7-7c87-9f17-b6b1dc048900" },
  } as unknown as MeResponse);
  qc.setQueryData(permissionKeys.mine, { role: "member", permissions });
  return qc;
}

const wrap = (qc: QueryClient, node: ReactNode) =>
  renderToStaticMarkup(<QueryClientProvider client={qc}>{node}</QueryClientProvider>);

function renderOffer(v: AgentCardConnectorOffer, qc = client(), agent = { id: NOVA, name: "Nova" }): string {
  return wrap(qc, <ConnectorOfferCard messageId={MESSAGE} card={card} view={v} agent={agent} />);
}

/** The control recorded under `key`, failing the test when it never rendered. */
function control(key: string): Recorded {
  const props = h.controls.get(key);
  if (!props) throw new Error(`no control recorded as ${key}`);
  return props;
}

/** The visible text of some markup: tags dropped, entities read back. */
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");

/** Every href value in the markup. */
const hrefs = (html: string) => [...html.matchAll(/\shref="([^"]*)"/g)].map((m) => m[1] ?? "");

/** Every opening tag carrying `data-testid="<id>"`. */
const tagsOf = (html: string, testId: string) =>
  [...html.matchAll(new RegExp(`<[a-z]+[^>]*data-testid="${testId}"[^>]*>`, "g"))].map((m) => m[0]);

beforeEach(() => {
  h.controls.clear();
  h.sets.length = 0;
  h.mcpDialog = null;
  h.vaultDialog = null;
  h.proposeDialog = null;
});
afterEach(() => {
  vi.mocked(toast).mockReset();
  vi.mocked(toast.error).mockReset();
  vi.mocked(toast.success).mockReset();
  for (const fn of [api.get, api.post, api.put, api.del, api.patch]) vi.mocked(fn).mockReset();
});

describe("connector offer: lookalikes (U-6)", () => {
  it("Checked by OCW candidate first and selected; registry-only rows Not reviewed, none selected, action disabled with 'Pick the server you mean.'", () => {
    const out = renderOffer(view());
    const [offer] = tagsOf(out, "connector-offer");
    expect(offer).toContain('data-variant="propose"');
    expect(offer).toContain('data-state="ready"');
    const candidates = tagsOf(out, "connector-candidate");
    // Collapsed: only the checked candidate shows, selected, with its badge and tooltip.
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toContain('data-source="directory"');
    expect(candidates[0]).toContain('data-selected="true"');
    expect(text(out)).toContain("Holded");
    expect(out).toMatch(/data-testid="connector-source-badge" data-checked="true"/);
    expect(text(out)).toContain("Checked by OCW");
    expect(text(out)).toContain("In OCW's reviewed list of official servers.");
    const [other] = tagsOf(out, "connector-other-matches");
    expect(other).toContain('aria-expanded="false"');
    expect(text(out)).toContain("Other matches · 3 (not reviewed)");
    expect(initialSelection(view())).toBe(0);
    expect(control("connector-propose").disabled).toBe(false);

    h.controls.clear();
    // A server that names a registry row as selected is not followed: a lookalike is never pre-selected.
    const registryOnly = view({ candidates: [lookalike(1), lookalike(2), lookalike(3)], selectedIndex: 0 });
    expect(initialSelection(registryOnly)).toBeNull();
    const only = renderOffer(registryOnly);
    const rows = tagsOf(only, "connector-candidate");
    expect(rows).toHaveLength(3);
    for (const r of rows) expect(r).toContain('data-selected="false"');
    expect(only.match(/data-checked="false"/g)).toHaveLength(3);
    expect(text(only)).toContain("Not reviewed");
    expect(text(only)).toContain(
      "From the public MCP registry. Anyone can publish there; check who made it.",
    );
    expect(only).toContain('role="radiogroup" aria-label="Which Holded server"');
    expect(only).not.toContain("connector-other-matches");
    const propose = control("connector-propose");
    expect(propose.disabled).toBe(true);
    const described = propose["aria-describedby"] as string;
    expect(only).toContain(`id="${described}"`);
    expect(only).toMatch(new RegExp(`id="${described}"[^>]*>Pick the server you mean\\.<`));
  });
});

describe("connector offer: untrusted text (U-7, C1)", () => {
  it("descriptions and URLs are plain text", () => {
    const hostile = lookalike(1, {
      description: '<a href="https://evil.example">x</a> **y**',
      repository: "github.com/acme/holded-mcp",
    });
    const out = renderOffer(
      view({ candidates: [hostile, lookalike(2, { auth: "key" })], selectedIndex: null }),
    );
    expect(text(out)).toContain('<a href="https://evil.example">x</a> **y**');
    expect(text(out)).toContain("Source: github.com/acme/holded-mcp");
    expect(hrefs(out).some((href) => href.includes("evil.example"))).toBe(false);
    expect(hrefs(out).some((href) => href.includes("github.com"))).toBe(false);
    // The registry name is mono plain text, and a registry row has no Docs link.
    expect(out).toMatch(/font-mono[^"]*">io\.github\.acme1\/holded-mcp</);
    expect(hrefs(out)).toEqual([]);
    expect(text(out)).toContain("API key");
    // Our directory's Docs link, the only link: new tab, no opener, no referrer.
    const directory = renderOffer(view());
    expect(hrefs(directory)).toEqual(["https://developers.holded.com/docs/mcp"]);
    const docs =
      directory.match(/<a [^>]*href="https:\/\/developers\.holded\.com\/docs\/mcp"[^>]*>/)?.[0] ?? "";
    expect(docs).toContain('target="_blank"');
    expect(docs).toContain('rel="noopener noreferrer"');
    // The meta line: the host in mono, then the sign-in words.
    expect(directory).toMatch(/<span class="[^"]*font-mono[^"]*">mcp\.holded\.com<\/span>/);
    expect(text(directory)).toContain("Sign-in (OAuth)");
    expect(text(out)).toContain("Sign-in not stated");
  });

  it("below 1024 a finger hits the whole candidate row and the Docs link's 44 px area (07.26-37, D-61)", () => {
    const out = renderOffer(view());
    // Each radio row is one label (the 44 px row a finger taps) and the radio is named by the candidate's name only.
    const rows = out.match(/<label [^>]*data-testid="connector-candidate"[^>]*>/g) ?? [];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain("min-h-11");
    const radio = out.match(/<input [^>]*type="radio"[^>]*>/)?.[0] ?? "";
    const named = radio.match(/aria-labelledby="([^"]+)"/)?.[1];
    expect(named).toBeTruthy();
    expect(out).toMatch(new RegExp(`id="${named}"[^>]*>(<span[^>]*>)?Holded<`));
    // No label inside a label: the name is a plain span.
    expect(out.match(/<label /g)).toHaveLength(rows.length);
    // The Docs link reaches 44 px through its ::after below 1024.
    const docs = out.match(/<a [^>]*href="https:\/\/developers\.holded\.com\/docs\/mcp"[^>]*>/)?.[0] ?? "";
    expect(docs).toContain("max-lg:after:absolute");
    expect(docs).toContain("max-lg:after:-inset-y-4");
  });

  it("every sign-in kind has its words", () => {
    expect(AUTH_WORDS).toEqual({
      oauth: "Sign-in (OAuth)",
      key: "API key",
      none: "No sign-in",
      unknown: "Sign-in not stated",
    });
    const kinds = (["oauth", "key", "none", "unknown"] as const).map((auth, i) => lookalike(i, { auth }));
    const out = text(renderOffer(view({ candidates: kinds, selectedIndex: null })));
    for (const words of Object.values(AUTH_WORDS)) expect(out).toContain(words);
  });
});

describe("connector offer: variants and states (UI-SPEC § 6.2, § 6.5)", () => {
  it("propose, add (an admin) and key, each with its account sentence", () => {
    const propose = renderOffer(view());
    expect(text(elementText(propose, "connector-propose"))).toContain("Propose to the admin");
    expect(text(propose)).toContain(
      "Your admins decide what's added. When it's approved, you connect your own account.",
    );

    const add = renderOffer(view({ variant: "add" }), client(["mcp.manage"]));
    expect(text(elementText(add, "connector-add"))).toContain("Add to the organization");
    expect(text(add)).toContain(
      "You add it for the organization. Then each person connects their own account, or you choose another sign-in.",
    );
    expect(add).not.toContain('data-testid="connector-propose"');

    const restHolded = { ...holded, host: "api.holded.com", auth: "key" as const };
    const key = renderOffer(view({ variant: "key", candidates: [restHolded] }));
    expect(text(elementText(key, "connector-key"))).toContain("Add a key");
    expect(text(key)).toContain("The key is yours. Nova uses it only when you ask.");

    const hasKey = renderOffer(
      view({ variant: "key", candidates: [restHolded], key: { label: "Holded API", botAllowed: false } }),
    );
    expect(text(hasKey)).toContain("You have a key: «Holded API». Nova can't use it yet.");
    expect(text(elementText(hasKey, "connector-key-allow"))).toContain("Let Nova use it");
    expect(hasKey).not.toContain('data-testid="connector-key"');
    const allowed = renderOffer(
      view({ variant: "key", candidates: [restHolded], key: { label: "Holded API", botAllowed: true } }),
    );
    expect(text(allowed)).toContain("You have a key: «Holded API». Nova can use it.");
    expect(allowed).not.toContain("connector-key-allow");
  });

  it("after the act: proposed, approved, not approved, expired, added and key added", () => {
    const proposed = renderOffer(view({ state: "proposed" }));
    expect(text(proposed)).toMatch(/Proposed by you · .+\. You'll get a notice when it's decided\./);
    expect(proposed).not.toContain("connector-propose");
    expect(connectorOfferPillOf({ state: "proposed" })).toEqual({ status: "pending", label: "Proposed" });

    const approved = renderOffer(view({ state: "approved" }));
    expect(text(approved)).toContain("An admin added Holded. Connect your own account.");
    const connect = tagsOf(approved, "connector-connect")[0] ?? "";
    expect(connect).toContain('href="/settings/connections"');
    expect(connect).toContain("border");
    expect(connectorOfferPillOf({ state: "approved" })).toEqual({ status: "succeeded", label: "Added" });

    const rejected = renderOffer(view({ state: "not_approved", reason: "We use <b>Sage</b>." }));
    expect(text(rejected)).toContain("An admin didn't approve it.");
    const reason = tagsOf(rejected, "connector-offer-reason")[0] ?? "";
    expect(reason).toContain("bg-muted/50");
    expect(rejected).toContain("We use &lt;b&gt;Sage&lt;/b&gt;.");
    expect(connectorOfferPillOf({ state: "not_approved" })).toEqual({
      status: "cancelled",
      label: "Not approved",
    });

    const expired = renderOffer(view({ state: "expired" }));
    expect(text(expired)).toContain("No decision in 30 days. You can propose it again.");
    expect(expired).toContain('data-testid="connector-propose"');

    expect(text(renderOffer(view({ state: "added", variant: "add" })))).toContain(
      "Holded is now available in your organization.",
    );
    expect(
      text(
        renderOffer(
          view({ state: "key_added", variant: "key", key: { label: "Holded API", botAllowed: true } }),
        ),
      ),
    ).toContain("Nova can use your key «Holded API» now. Ask again.");
  });

  it("the pill follows the viewer's state", () => {
    expect(connectorOfferPillOf({ state: "ready" })).toEqual({ status: "info", label: "Not set up" });
    expect(connectorOfferPillOf({ state: "read_only" })).toEqual({ status: "info", label: "Not set up" });
    expect(connectorOfferPillOf({ state: "added" })).toEqual({ status: "succeeded", label: "Added" });
    expect(connectorOfferPillOf({ state: "key_added" })).toEqual({ status: "succeeded", label: "Key added" });
    expect(connectorOfferPillOf({ state: "expired" })).toEqual({ status: "info", label: "Expired" });
  });

  it("another reader sees text and 'Only {asker} can propose this from here.'", () => {
    const out = renderOffer(view({ state: "read_only" }));
    expect(tagsOf(out, "connector-candidate")).toHaveLength(1);
    expect(text(out)).toContain("Holded");
    for (const id of ["connector-propose", "connector-add", "connector-key"]) {
      expect(out).not.toContain(`data-testid="${id}"`);
    }
    expect(out).not.toContain('role="radiogroup"');
    expect(text(out)).toContain("Only Ana can propose this from here.");
    expect(text(renderOffer(view({ state: "read_only", askerName: null })))).toContain(
      "Only the person who asked can propose this from here.",
    );
  });
});

describe("connector offer: acts go through the card route (T-0726-28-T)", () => {
  it("Propose opens the Propose dialog in card mode with the selected candidate", () => {
    renderOffer(view());
    (control("connector-propose").onClick as () => void)();
    expect(h.sets).toContainEqual({ kind: "propose", candidate: 0 });
    expect(api.post).not.toHaveBeenCalled();

    wrap(
      client(),
      <ConnectorOfferDialogs
        dialog={{ kind: "propose", candidate: 0 }}
        messageId={MESSAGE}
        view={view()}
        canAdd={false}
        onClose={() => {}}
      />,
    );
    expect(h.proposeDialog?.open).toBe(true);
    // Card mode: the server reads the URL from its stored card, so the dialog gets only names and the index.
    expect(h.proposeDialog?.mode).toEqual({
      kind: "card",
      messageId: MESSAGE,
      candidate: 0,
      summary: {
        serviceName: "Holded",
        name: "Holded",
        source: "directory",
        host: "mcp.holded.com",
        auth: "oauth",
      },
    });
  });

  it("Add posts { action: 'add', candidate } and opens the MCP server dialog with the server's prefill", async () => {
    const prefill = {
      name: "Holded",
      url: "https://mcp.holded.com/mcp",
      transport: "streamable-http" as const,
      authMode: "per_member_oauth" as const,
    };
    vi.mocked(api.post).mockResolvedValueOnce({ kind: "mcp_prefill", prefill });
    renderOffer(view({ variant: "add" }), client(["mcp.manage"]));
    (control("connector-add").onClick as () => void)();
    await vi.waitFor(() =>
      expect(api.post).toHaveBeenCalledWith(
        `/api/v1/cards/${MESSAGE}/connector-offer`,
        expect.objectContaining({ body: { action: "add", candidate: 0 } }),
      ),
    );
    await vi.waitFor(() => expect(h.sets).toContainEqual({ kind: "mcp", prefill }));

    wrap(
      client(["mcp.manage"]),
      <ConnectorOfferDialogs
        dialog={{ kind: "mcp", prefill }}
        messageId={MESSAGE}
        view={view({ variant: "add" })}
        canAdd
        onClose={() => {}}
      />,
    );
    expect(h.mcpDialog?.open).toBe(true);
    expect(h.mcpDialog?.server).toBeNull();
    expect(h.mcpDialog?.prefill).toEqual(prefill);
  });

  it("Add a key posts { action: 'key' } and opens the keychain dialog prefilled with the agent checked", async () => {
    const res = {
      kind: "vault_prefill" as const,
      prefill: {
        name: "Holded API",
        hosts: ["api.holded.com"],
        header: "key",
        scheme: "raw" as const,
        agentIds: [NOVA],
      },
    };
    vi.mocked(api.post).mockResolvedValueOnce(res);
    renderOffer(view({ variant: "key", candidates: [{ ...holded, host: "api.holded.com", auth: "key" }] }));
    (control("connector-key").onClick as () => void)();
    await vi.waitFor(() =>
      expect(api.post).toHaveBeenCalledWith(
        `/api/v1/cards/${MESSAGE}/connector-offer`,
        expect.objectContaining({ body: { action: "key" } }),
      ),
    );
    const dialog = offerDialogOf(res, { service: "Holded", agentName: "Nova" });
    await vi.waitFor(() => expect(h.sets).toContainEqual(dialog));
    expect(dialog).toEqual({
      kind: "vault",
      mode: {
        kind: "new",
        scope: "personal",
        prefill: {
          name: "Holded API",
          hosts: ["api.holded.com"],
          header: "key",
          scheme: "raw",
          agentIds: [NOVA],
        },
      },
      context: { service: "Holded", agent: "Nova", host: "api.holded.com" },
    });

    wrap(
      client(),
      <ConnectorOfferDialogs
        dialog={dialog}
        messageId={MESSAGE}
        view={view({ variant: "key" })}
        canAdd={false}
        onClose={() => {}}
      />,
    );
    expect(h.vaultDialog?.mode).toEqual(dialog?.kind === "vault" ? dialog.mode : null);
    expect(h.vaultDialog?.context).toEqual({ service: "Holded", agent: "Nova", host: "api.holded.com" });
  });

  it("a refused act toasts the proposal sentence or the offline sentence; a sent proposal opens nothing", async () => {
    const { ApiRequestError } = await import("@/lib/api");
    vi.mocked(api.post).mockRejectedValueOnce(
      new ApiRequestError(0, "network_error", "Can't reach the server"),
    );
    renderOffer(view({ variant: "add" }), client(["mcp.manage"]));
    (control("connector-add").onClick as () => void)();
    await vi.waitFor(() =>
      expect(vi.mocked(toast.error)).toHaveBeenCalledWith(
        "You're offline. Try again when you're back online.",
      ),
    );
    expect(
      offerDialogOf({ kind: "vault_item", itemId: MESSAGE }, { service: "Holded", agentName: "Nova" }),
    ).toEqual({ kind: "vault_item", itemId: MESSAGE });
  });
});

describe("connector setup card (D-33, UI-SPEC § 6.7)", () => {
  const setup = (over: Partial<AgentCardConnectorSetup> = {}): AgentCardConnectorSetup => ({
    agentId: FINANZAS,
    serverId: HOLDED_SERVER,
    serverName: "Holded",
    host: "mcp.holded.com",
    authLabel: "Member sign-in",
    toolCount: 14,
    state: "not_set_up",
    canSetUp: true,
    ...over,
  });
  const renderSetup = (v: AgentCardConnectorSetup) =>
    wrap(
      client(),
      <ConnectorSetupCard
        messageId={MESSAGE}
        card={{ ...card, kind: "connector_setup", title: "Set up Holded for Finanzas" } as AgentCard}
        view={v}
        agent={{ id: FINANZAS, name: "Finanzas" }}
      />,
    );

  it("the setup card pill per state", () => {
    const out = renderSetup(setup());
    expect(out).toContain('data-testid="connector-setup"');
    expect(text(out)).toContain(
      "Finanzas can use Holded with each person's own account, or with one fixed account you connect for everyone who talks to it.",
    );
    expect(text(out)).toContain("mcp.holded.com · Member sign-in · 14 tools");
    expect(text(elementText(out, "connector-setup-open"))).toContain("Set up");
    expect(connectorSetupPillOf({ state: "not_set_up" })).toEqual({ status: "info", label: "Not set up" });
    expect(connectorSetupPillOf({ state: "fixed" })).toEqual({ status: "succeeded", label: "Fixed account" });
    expect(connectorSetupPillOf({ state: "member" })).toEqual({
      status: "succeeded",
      label: "Each person's account",
    });

    const denied = renderSetup(setup({ canSetUp: false }));
    expect(denied).not.toContain('data-testid="connector-setup-open"');
    expect(text(denied)).toContain("Only people who manage Finanzas can set this up.");
  });

  it("Set up opens the G3 sheet for the card's bot and server", () => {
    renderSetup(setup());
    // Closed until pressed: the sheet is mounted with no server.
    expect(h.setupSheet).toMatchObject({ agentId: FINANZAS, serverId: null, serverName: "Holded" });
    (control("connector-setup-open").onClick as () => void)();
    expect(h.sets).toContain(true);
  });
});

/** One test id's element, from its opening tag to the end of its markup. */
function elementText(html: string, testId: string, close = "</button>"): string {
  const at = html.indexOf(`data-testid="${testId}"`);
  if (at === -1) throw new Error(`no ${testId} in the markup`);
  const start = html.lastIndexOf("<", at);
  return html.slice(start, html.indexOf(close, start) + close.length);
}

// The pure body is the same block the person's own find result renders (R10).
describe("ConnectorOfferBody", () => {
  it("renders without a card frame or a query", () => {
    const out = renderToStaticMarkup(
      <ConnectorOfferBody
        view={view()}
        agentName="Nova"
        canAct
        busy={false}
        proposedAt={null}
        onPropose={() => {}}
        onAdd={() => {}}
        onAddKey={() => {}}
        onLetAgentUse={() => {}}
      />,
    );
    expect(out).toContain('data-testid="connector-offer"');
  });
});
