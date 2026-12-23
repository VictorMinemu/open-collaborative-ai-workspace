import type {
  BotCapabilityView,
  BotConnectorSetup,
  BotConnectorTestResponse,
  CatalogTool,
  MeResponse,
} from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToolsSection } from "@/components/bots/tools-section";
import { ApiRequestError, api } from "@/lib/api";
import { approvalPolicyKeys } from "@/lib/approval-policy-queries";
import { botConnectorKeys } from "@/lib/bot-connector-queries";
import { capabilityKeys } from "@/lib/capability-queries";
import { mcpKeys } from "@/lib/mcp-queries";
import { permissionKeys } from "@/lib/permissions";
import { queryKeys } from "@/lib/queries";
import { accountChoiceOf, ConnectorSetupSheet } from "./connector-setup-sheet";

/**
 * The G3 guided sheet (07.26 D-29…D-33; UI-SPEC § 8), rendered to static markup in node: the sheet and its dialogs render
 * in place, buttons are recorded with their props by test id, `useState` setters are recorded and a state can be seeded
 * for one render (a static render never re-renders), so a test sees what the person sees after a press.
 */

type Recorded = Record<string, unknown>;

const h = vi.hoisted(() => ({
  controls: new Map<string, Record<string, unknown>>(),
  sets: [] as unknown[],
  /** One render's first `useState(<key>)` starts at the value instead (consumed once). */
  seeds: new Map<unknown, unknown>(),
}));

const record = (props: Recorded) => {
  const testId = props["data-testid"];
  if (typeof testId === "string") h.controls.set(testId, props);
};

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const useState = ((init: unknown) => {
    const seeded = h.seeds.has(init);
    const start = seeded ? h.seeds.get(init) : init;
    if (seeded) h.seeds.delete(init);
    const [value, set] = actual.useState(start);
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
// The sheet and both dialogs in place, without Base UI (its portal renders nothing on a server).
const inPlace = vi.hoisted(() => async () => {
  const { createElement, Fragment } = await import("react");
  const pass =
    (tag: string) =>
    ({ children, ...p }: Record<string, unknown> & { children?: import("react").ReactNode }) =>
      createElement(
        tag,
        { "data-testid": p["data-testid"], "data-side": p.side, className: p.className as string },
        children,
      );
  const Root = ({ open, children }: { open: boolean; children: import("react").ReactNode }) =>
    open ? createElement(Fragment, null, children) : null;
  return { pass, Root };
});
vi.mock("@/components/ui/sheet", async () => {
  const { pass, Root } = await inPlace();
  return {
    Sheet: Root,
    SheetContent: pass("div"),
    SheetTitle: pass("h2"),
    SheetDescription: pass("p"),
  };
});
vi.mock("@/components/ui/dialog", async () => {
  const { pass, Root } = await inPlace();
  return {
    Dialog: Root,
    DialogContent: pass("div"),
    DialogHeader: pass("div"),
    DialogFooter: pass("div"),
    DialogTitle: pass("h2"),
    DialogDescription: pass("p"),
  };
});
vi.mock("@/components/ui/panel-dialog", async () => {
  const { pass, Root } = await inPlace();
  return {
    Dialog: Root,
    DialogContent: pass("div"),
    DialogHeader: pass("div"),
    DialogBody: pass("div"),
    DialogFooter: pass("div"),
    DialogTitle: pass("h2"),
    DialogDescription: pass("p"),
  };
});

const FINANZAS = "7a1e2b3c-4d5e-4f60-8a71-0000000000f1";
const HOLDED = "7a1e2b3c-4d5e-4f60-8a71-0000000000e1";
const DOCS = "7a1e2b3c-4d5e-4f60-8a71-0000000000d1";
const PLUGIN = "7a1e2b3c-4d5e-4f60-8a71-0000000000c1";
const ME = "7a1e2b3c-4d5e-4f60-8a71-000000000001";
const BASE = `/api/v1/agents/${FINANZAS}/connectors/${HOLDED}`;

function tool(sourceId: string, name: string, over: Partial<CatalogTool> = {}): CatalogTool {
  const prefix = sourceId === HOLDED ? "holded" : "docs";
  return {
    sourceKind: "mcp",
    sourceId,
    sourceName: sourceId === HOLDED ? "Holded" : "Docs",
    tool: `${prefix}__${name}`,
    title: null,
    description: null,
    sideEffecting: false,
    granted: false,
    effective: false,
    reason: null,
    ...over,
  } as CatalogTool;
}

const holdedTools = [
  tool(HOLDED, "list_invoices", { granted: true, effective: true }),
  tool(HOLDED, "create_invoice", { sideEffecting: true }),
  tool(HOLDED, "send_email", { sideEffecting: true, granted: true, effective: true }),
  tool(HOLDED, "delete_contact", { sideEffecting: true }),
];

function caps(over: Partial<BotCapabilityView> = {}): BotCapabilityView {
  return {
    agentId: FINANZAS,
    scope: "team",
    tools: [...holdedTools, tool(DOCS, "search", { granted: true, effective: true })],
    viewerCan: ["bot.read", "bot.configure"],
    ...over,
  } as BotCapabilityView;
}

function setup(over: Partial<BotConnectorSetup> = {}): BotConnectorSetup {
  return {
    agentId: FINANZAS,
    agentName: "Finanzas",
    server: {
      id: HOLDED,
      name: "Holded",
      host: "mcp.holded.com",
      transport: "streamable-http",
      authMode: "per_member_oauth",
      scopes: [],
      status: "ready",
      lastProbeAt: "2026-12-11T10:20:00.000Z",
      toolCount: 4,
    },
    rules: { always: ["create_invoice"], afterOutside: ["send_email"], approver: "asker" },
    account: { mode: "member", fixedAllowed: true, blockedReason: null },
    connection: null,
    canConfigure: true,
    ...over,
  };
}

const SAM = ["bot.read", "bot.configure", "mcp.manage"];

function client(
  opts: {
    permissions?: string[];
    setup?: BotConnectorSetup | ApiRequestError | null;
    manageRules?: boolean;
  } = {},
): QueryClient {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  qc.setQueryData(queryKeys.me, {
    user: { id: ME },
    organization: { id: "01a11635-d6e7-7c87-9f17-b6b1dc048900" },
  } as unknown as MeResponse);
  qc.setQueryData(permissionKeys.mine, { role: "member", permissions: opts.permissions ?? SAM });
  qc.setQueryData(capabilityKeys.bot(FINANZAS), caps());
  qc.setQueryData(approvalPolicyKeys.access, {
    manageable: { organization: opts.manageRules ?? true, unitIds: [] },
  });
  // The admin's server list (mcp.manage only) carries the probe's destructive flag.
  qc.setQueryData(mcpKeys.servers, {
    servers: [
      {
        id: HOLDED,
        name: "Holded",
        authMode: "per_member_oauth",
        tools: [
          {
            name: "delete_contact",
            openclawName: "holded__delete_contact",
            readOnly: false,
            destructive: true,
          },
          {
            name: "list_invoices",
            openclawName: "holded__list_invoices",
            readOnly: true,
            destructive: false,
          },
        ],
      },
    ],
    sandbox: { available: false, servers: [] },
  });
  const s = opts.setup === undefined ? setup() : opts.setup;
  if (s instanceof ApiRequestError) {
    const query = qc.getQueryCache().build(qc, { queryKey: botConnectorKeys.setup(FINANZAS, HOLDED) });
    query.setState({ status: "error", error: s, fetchStatus: "idle", errorUpdateCount: 1 });
  } else if (s) {
    qc.setQueryData(botConnectorKeys.setup(FINANZAS, HOLDED), s);
  }
  return qc;
}

function render(qc: QueryClient = client()): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <ConnectorSetupSheet agentId={FINANZAS} serverId={HOLDED} serverName="Holded" onOpenChange={() => {}} />
    </QueryClientProvider>,
  );
}

function control(key: string): Recorded {
  const props = h.controls.get(key);
  if (!props) throw new Error(`no control recorded as ${key}`);
  return props;
}

const press = (testId: string) => (control(testId).onClick as () => void)();

const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");

/** The markup of the element carrying `data-testid="<id>"`, up to the next section. */
function section(html: string, id: string): string {
  const start = html.indexOf(`data-testid="${id}"`);
  if (start === -1) throw new Error(`no ${id}`);
  const next = html.indexOf("<section", start + 1);
  return html.slice(start, next === -1 ? undefined : next);
}

beforeEach(() => {
  h.controls.clear();
  h.sets.length = 0;
  h.seeds.clear();
});
afterEach(() => {
  for (const fn of [api.get, api.post, api.put, api.del, api.patch]) vi.mocked(fn).mockReset();
  vi.unstubAllGlobals();
});

describe("ConnectorSetupSheet: header, About and Tools (UI-SPEC § 8)", () => {
  it("titles the sheet with the server, its status and the bot, and lists the server's facts without the path", () => {
    const out = render();
    expect(out).toContain('data-testid="connector-setup-sheet"');
    expect(out).toContain("sm:w-[36rem]");
    const header = text(out.slice(0, out.indexOf('data-testid="setup-about"')));
    expect(header).toContain("Holded");
    expect(header).toContain("Ready");
    expect(header).toContain("For Finanzas · MCP server");
    const connector = out.match(/<a\b[^>]*data-testid="setup-connector-page"[^>]*>/)?.[0];
    expect(connector).toContain("max-lg:min-h-11");

    expect(out.indexOf('data-testid="setup-account"')).toBeLessThan(out.indexOf('data-testid="setup-tools"'));
    expect(out.indexOf('data-testid="setup-test"')).toBeLessThan(out.indexOf('data-testid="setup-tools"'));
    expect(out).toMatch(/<details[^>]*>.*About this server/s);
    const about = section(out, "setup-about");
    expect(header).toContain("mcp.holded.com");
    expect(header).not.toContain("mcp.holded.com/mcp");
    const words = text(about);
    for (const w of ["Transport", "Streamable HTTP", "Sign-in", "Member sign-in", "Scopes", "None asked"]) {
      expect(words).toContain(w);
    }
    expect(words).toMatch(/Last checked \d/);

    // Scopes are a comma list; a member's pending server waits for a member, never for the runtime.
    const pending = render(
      client({
        setup: setup({
          server: { ...setup().server, status: "pending", scopes: ["invoices.read", "contacts.read"] },
        }),
      }),
    );
    expect(text(pending)).toContain("Requested permissions invoices.read, contacts.read");
    expect(pending.indexOf("invoices.read")).toBeLessThan(pending.indexOf('data-testid="setup-account"'));
    expect(text(pending)).toContain("Waiting for a member to connect");
    expect(text(pending)).not.toContain("Waiting for the runtime");
  });

  it("lists only this server's tools with their switches, badges and approval chips, and the rules as sentences", () => {
    const out = render();
    const tools = section(out, "setup-tools");
    expect(text(tools)).toContain("Tools Finanzas may use");
    expect(text(tools)).toContain("2 of 4 on");
    expect(tools.match(/data-testid="tool-row"/g)).toHaveLength(4);
    expect(tools).not.toContain("docs__search");
    expect(tools.match(/data-testid="tool-switch"/g)).toHaveLength(4);
    expect(tools).toContain('data-testid="tool-source-bulk"');
    expect(tools).toContain('data-testid="tool-effect"');
    // Only the probe's destructive tool reads "Deletes data".
    const rows = tools.split('data-testid="tool-row"').slice(1);
    const row = (name: string) => rows.find((r) => r.includes(`data-tool="holded__${name}"`)) ?? "";
    expect(text(row("delete_contact"))).toContain("Deletes data");
    expect(text(row("create_invoice"))).not.toContain("Deletes data");
    expect(text(row("create_invoice"))).toContain("Needs approval");
    expect(text(row("send_email"))).toContain("Asks after outside content");
    expect(text(row("list_invoices"))).not.toMatch(/Needs approval|Asks after outside content/);
    // No Details inside the sheet: it is the details.
    expect(tools).not.toContain('data-testid="tool-source-details"');

    const rules = text(section(out, "setup-rules"));
    expect(rules).toContain("Always ask: create_invoice.");
    expect(rules).toContain("Ask after outside content: send_email.");
    expect(rules).toContain("Approved by the person who asked.");
    expect(section(out, "setup-rules")).toContain('href="/settings/approval-policies"');

    const none = render(
      client({
        setup: setup({ rules: { always: [], afterOutside: [], approver: null } }),
        manageRules: false,
      }),
    );
    expect(text(section(none, "setup-rules"))).toContain(
      "No approval rules. Finanzas uses the tools that are on without asking.",
    );
    expect(section(none, "setup-rules")).not.toContain("/settings/approval-policies");

    // No tools yet: the empty sentence instead of rows.
    const qc = client();
    qc.setQueryData(capabilityKeys.bot(FINANZAS), caps({ tools: [] }));
    expect(text(section(render(qc), "setup-tools"))).toContain(
      "No tools found yet. They appear after the first connection.",
    );
  });
});

describe("ConnectorSetupSheet: Account (D-30, U-16)", () => {
  it("offers each person's account or a fixed one, disabled with its reason for whoever the server says may not", () => {
    const sam = section(render(), "setup-account");
    expect(sam).toContain('role="radiogroup"');
    expect(sam).toContain('aria-label="Account Finanzas uses"');
    expect(text(sam)).toContain("Each person's own account");
    expect(text(sam)).toContain("Each person connects Holded in Settings › Connections.");
    expect(text(sam)).toContain("One shared account");
    expect(text(sam)).toContain("One account for everyone who talks to Finanzas.");
    expect(sam).not.toContain("aria-disabled");

    // Mia: a team bot without mcp.manage. Only the fixed option is disabled, with Lock and the reason.
    const mia = section(
      render(
        client({
          permissions: ["bot.read", "bot.configure"],
          setup: setup({
            account: { mode: "member", fixedAllowed: false, blockedReason: "needs_mcp_manage" },
          }),
        }),
      ),
      "setup-account",
    );
    const fixed = mia.slice(mia.indexOf('data-testid="setup-account-fixed"'));
    expect(fixed).toMatch(/aria-disabled="true"/);
    expect(fixed).toContain("lucide-lock");
    expect(text(fixed)).toContain("Only admins who manage MCP servers can give a team bot a fixed account.");
    const member = mia.slice(
      mia.indexOf('data-testid="setup-account-member"'),
      mia.indexOf('data-testid="setup-account-fixed"'),
    );
    expect(member).not.toContain("aria-disabled");

    // A reader who can't configure the bot: both read-only, one reason.
    const reader = section(
      render(
        client({
          permissions: ["bot.read"],
          setup: setup({
            canConfigure: false,
            account: { mode: "member", fixedAllowed: false, blockedReason: "needs_bot_configure" },
          }),
        }),
      ),
      "setup-account",
    );
    expect(reader.match(/aria-disabled="true"/g)).toHaveLength(2);
    expect(text(reader)).toContain("Only people who manage Finanzas can change this.");

    // An organization-account server: one checked, read-only card.
    const org = section(
      render(
        client({
          setup: setup({
            server: { ...setup().server, authMode: "org_oauth" },
            account: { mode: "organization", fixedAllowed: false, blockedReason: "org_credential_mode" },
          }),
        }),
      ),
      "setup-account",
    );
    expect(text(org)).toContain("The organization's account");
    expect(text(org)).toContain("Finanzas acts with the organization's Holded account, whoever asks.");
    expect(org).not.toContain("One shared account");
    expect(org).toMatch(/checked=""/);
  });

  it("decides each choice from the server's offer and never sends a mode it did not offer", () => {
    const member = setup();
    expect(accountChoiceOf(member, "fixed")).toBe("put_fixed");
    expect(accountChoiceOf(member, "member")).toBe("none");
    const blocked = setup({
      account: { mode: "member", fixedAllowed: false, blockedReason: "needs_mcp_manage" },
    });
    expect(accountChoiceOf(blocked, "fixed")).toBe("none");
    expect(accountChoiceOf(setup({ canConfigure: false }), "fixed")).toBe("none");
    const org = setup({
      account: { mode: "organization", fixedAllowed: false, blockedReason: "org_credential_mode" },
    });
    expect(accountChoiceOf(org, "member")).toBe("none");
    const connected = setup({
      account: { mode: "fixed", fixedAllowed: true, blockedReason: null },
      connection: { status: "connected", connectedAs: "facturas@acme.es", connectedAt: null },
    });
    expect(accountChoiceOf(connected, "member")).toBe("confirm_switch");
    const unconnected = setup({ account: { mode: "fixed", fixedAllowed: true, blockedReason: null } });
    expect(accountChoiceOf(unconnected, "member")).toBe("put_member");
  });

  it("fixed and not connected: OAuth signs in in the browser with a bot-bound state, and the shared sentence shows", async () => {
    const assign = vi.fn();
    vi.stubGlobal("window", { location: { assign } });
    const fixed = setup({
      account: { mode: "fixed", fixedAllowed: true, blockedReason: null },
      connection: { status: "pending", connectedAs: null, connectedAt: null },
    });
    const out = render(client({ setup: fixed }));
    expect(text(section(out, "setup-connect"))).toContain("Connect in browser");
    expect(text(out)).toContain("Everyone who can talk to Finanzas will act in Holded with this account.");
    expect(out).toContain('data-testid="setup-shared-sentence"');

    vi.mocked(api.post).mockResolvedValueOnce({
      authorizeUrl: "https://auth.holded.com/authorize?state=bot",
    });
    press("setup-connect-browser");
    await vi.waitFor(() =>
      expect(assign).toHaveBeenCalledWith("https://auth.holded.com/authorize?state=bot"),
    );
    expect(api.post).toHaveBeenCalledWith(`${BASE}/connect`, expect.anything());
    expect(h.sets).toContain("waiting");

    h.seeds.set("idle", "waiting");
    const waiting = render(client({ setup: fixed }));
    expect(text(section(waiting, "setup-connect"))).toContain("Waiting for the sign-in to finish…");
    press("setup-connect-cancel");
    expect(h.sets).toContain("idle");
  });

  it("fixed with a key: Add the key opens a write-only key dialog for the bot that PUTs the bot's secret", async () => {
    const keyed = setup({
      server: { ...setup().server, authMode: "per_member_secret" },
      account: { mode: "fixed", fixedAllowed: true, blockedReason: null },
      connection: null,
    });
    render(client({ setup: keyed }));
    press("setup-connect-key");
    expect(h.sets).toContain("add");

    h.seeds.set("closed", "add");
    h.seeds.set("", "hk_live_123");
    const out = render(client({ setup: keyed }));
    expect(out).toContain('data-testid="setup-key-dialog"');
    expect(text(out)).toContain("Key for Finanzas");
    expect(out).toContain('type="password"');
    expect(out).toContain('autoComplete="new-password"');

    vi.mocked(api.put).mockResolvedValueOnce(undefined);
    press("setup-key-save");
    await vi.waitFor(() =>
      expect(api.put).toHaveBeenCalledWith(`${BASE}/secret`, { body: { value: "hk_live_123" } }),
    );
  });

  it("connected: Connected as, Replace and Disconnect; leaving the fixed account asks first, then disconnects and switches", async () => {
    const connected = setup({
      account: { mode: "fixed", fixedAllowed: true, blockedReason: null },
      connection: {
        status: "connected",
        connectedAs: "facturas@acme.es",
        connectedAt: "2026-12-11T10:00:00.000Z",
      },
    });
    const out = render(client({ setup: connected }));
    expect(text(section(out, "setup-connected"))).toContain("Connected as facturas@acme.es");
    expect(h.controls.has("setup-replace")).toBe(true);
    expect(h.controls.has("setup-disconnect")).toBe(true);
    expect(out).toContain('data-testid="setup-shared-sentence"');

    press("setup-disconnect");
    expect(h.sets).toContain("switch");

    h.seeds.set("none", "switch");
    const asking = text(render(client({ setup: connected })));
    expect(asking).toContain("Stop using the fixed account?");
    expect(asking).toContain(
      "Finanzas will use each person's own account. The fixed account is disconnected and its credential deleted.",
    );
    expect(asking).toContain("Keep it");
    expect(control("setup-switch-confirm").variant).toBe("destructive");

    vi.mocked(api.del).mockResolvedValueOnce(undefined);
    vi.mocked(api.put).mockResolvedValueOnce(undefined);
    press("setup-switch-confirm");
    await vi.waitFor(() =>
      expect(api.put).toHaveBeenCalledWith(`${BASE}/account`, { body: { mode: "member" } }),
    );
    expect(api.del).toHaveBeenCalledWith(`${BASE}/connection`);
    expect(vi.mocked(api.del).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(api.put).mock.invocationCallOrder[0] ?? 0,
    );

    // A sign-in that stopped working asks to reconnect.
    const broken = render(
      client({
        setup: setup({
          account: { mode: "fixed", fixedAllowed: true, blockedReason: null },
          connection: { status: "needs_reconnect", connectedAs: "facturas@acme.es", connectedAt: null },
        }),
      }),
    );
    expect(text(broken)).toContain("The Holded sign-in stopped working.");
    expect(h.controls.has("setup-reconnect")).toBe(true);
  });

  it("Test lists the tools with the account the bot will use and says whose", async () => {
    const out = render();
    expect(text(section(out, "setup-test"))).toContain("Checks which tools this account can use.");
    vi.mocked(api.post).mockResolvedValueOnce({
      ok: true,
      account: "member",
      accountLabel: null,
      toolCount: 14,
      tools: [],
    } satisfies BotConnectorTestResponse);
    press("setup-test-run");
    await vi.waitFor(() => expect(api.post).toHaveBeenCalledWith(`${BASE}/test`, expect.anything()));

    const results: Array<[BotConnectorTestResponse, string]> = [
      [
        { ok: true, account: "fixed", accountLabel: "facturas@acme.es", toolCount: 14, tools: [] },
        "Works · 14 tools with facturas@acme.es",
      ],
      [
        { ok: true, account: "member", accountLabel: null, toolCount: 14, tools: [] },
        "Works · 14 tools with your account",
      ],
      [
        { ok: false, code: "own_account_missing" },
        "Connect your own Holded account in Settings › Connections to test.",
      ],
      [{ ok: false, code: "unreachable" }, "Couldn't reach the server."],
    ];
    for (const [result, sentence] of results) {
      h.seeds.set("untested", result);
      expect(text(section(render(), "setup-test"))).toContain(sentence);
    }
  });
});

describe("ConnectorSetupSheet: states", () => {
  it("loading shows skeletons, an error offers Try again, a removed server says so, and the footer has only Done", () => {
    const loading = render(client({ setup: null }));
    expect(loading).toContain('data-slot="skeleton"');
    expect(loading).not.toContain('data-testid="setup-about"');

    const failed = render(client({ setup: new ApiRequestError(500, "internal", "x") }));
    expect(text(failed)).toContain("Couldn't load Holded.");
    expect(text(failed)).toContain("Try again");

    const removed = render(client({ setup: new ApiRequestError(404, "connector_not_found", "x") }));
    expect(text(removed)).toContain("This server was removed.");
    expect(removed).toContain('data-testid="setup-done"');
    expect(removed).not.toContain("Try again");

    const out = render();
    const footer = out.slice(out.lastIndexOf("<div", out.indexOf('data-testid="setup-done"')));
    expect(footer).toContain('data-testid="setup-done"');
    expect(text(footer).trim()).toBe("Done");
  });
});

describe("ToolsSection: Details (CD-8)", () => {
  it("shows one Details button on an MCP source, before Manage, never on a plugin", () => {
    const view = {
      agentId: FINANZAS,
      scope: "team",
      tools: [
        { ...tool(DOCS, "search"), sourceName: "ERP" },
        {
          sourceKind: "plugin",
          sourceId: PLUGIN,
          sourceName: "Calendar",
          tool: "calendar_list",
          title: null,
          description: null,
          sideEffecting: false,
          granted: false,
          effective: false,
          reason: null,
        },
      ],
      viewerCan: ["bot.read", "bot.configure"],
    } as unknown as BotCapabilityView;
    const out = renderToStaticMarkup(
      <QueryClientProvider client={client()}>
        <ToolsSection view={view} />
      </QueryClientProvider>,
    );
    expect(out.match(/data-testid="tool-source-details"/g)).toHaveLength(1);
    expect(out).toContain('aria-label="Details for ERP"');
    const erp = out.slice(out.indexOf('data-source="ERP"'), out.indexOf('data-source="Calendar"'));
    expect(erp.indexOf('data-testid="tool-source-details"')).toBeLessThan(
      erp.indexOf('href="/settings/mcp-servers"'),
    );
    expect(String(control("tool-source-details").className)).toContain("max-lg:h-11");
    press("tool-source-details");
    expect(h.sets).toContain(DOCS);
  });
});
