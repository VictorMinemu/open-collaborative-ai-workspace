import type { MemberConnectorList, MeResponse } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type * as ReactModule from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as ButtonModule from "@/components/ui/button";
import type * as ApiModule from "@/lib/api";
import { ApiRequestError, api } from "@/lib/api";
import type * as ConfigModule from "@/lib/config";
import { connectorKeys, selectedShareAccount, useDisconnect } from "@/lib/connector-queries";
import type * as DesktopModule from "@/lib/desktop";
import { queryKeys } from "@/lib/queries";
import { ConnectionsPage } from "./connections-page";
import { ConnectionsSettings, connectionsArrivalTargets } from "./connections-settings";

/**
 * Settings › Connections › "Missing a service?" and My proposals (07.26 D-27, R17; UI-SPEC § 7.1, § 7.2), rendered to
 * static markup in node: plan 20's `ProposeConnectorDialog` and plan 21's `MyProposals` are recorded with their props,
 * buttons are recorded by test id, and `useState` setters are recorded with a state seedable for one render (a static
 * render never re-renders) so a test sees what the person sees after a press.
 */

it("resolves only the requested member account on this connector for a board share", () => {
  const accounts = [
    { id: "one", label: "Operations" },
    { id: "two", label: "Sales" },
  ];
  expect(selectedShareAccount("server", "two", { server: { id: "server" }, accounts })).toEqual(accounts[1]);
  expect(selectedShareAccount("server", "gone", { server: { id: "server" }, accounts })).toBeUndefined();
  expect(selectedShareAccount("other", "two", { server: { id: "server" }, accounts })).toBeUndefined();
  expect(selectedShareAccount("server", "", { server: { id: "server" }, accounts })).toBeUndefined();
});

type Recorded = Record<string, unknown>;

const h = vi.hoisted(() => ({
  search: "",
  controls: new Map<string, Record<string, unknown>>(),
  sets: [] as unknown[],
  /** One render's first `useState(<key>)` starts at the value instead (consumed once). */
  seeds: new Map<unknown, unknown>(),
  dialog: null as Record<string, unknown> | null,
  mine: null as Record<string, unknown> | null,
  /** ADR-0116: the installed workspace bridge is present. */
  installed: false,
  desktop: null as Record<string, unknown> | null,
  signInState: { kind: "idle" } as Record<string, unknown>,
  start: vi.fn(),
  cancel: vi.fn(),
  onEnd: null as ((end: Record<string, unknown>) => void) | null,
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof ReactModule>();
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
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/settings/connections",
  useSearchParams: () => new URLSearchParams(h.search),
}));
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});
vi.mock("@/lib/permissions", () => ({ useCan: () => false }));
vi.mock("@/components/shell/module-gate", async (original) => ({
  ...(await original<typeof import("@/components/shell/module-gate")>()),
  useModule: () => "off",
}));
vi.mock("@/lib/config", async (importOriginal) => {
  const actual = await importOriginal<typeof ConfigModule>();
  const base = actual.getRuntimeConfig();
  return { ...actual, getRuntimeConfig: () => (h.installed ? { ...base, workspace: {} } : base) };
});
vi.mock("@/lib/desktop", async (importOriginal) => {
  const actual = await importOriginal<typeof DesktopModule>();
  return { ...actual, useDesktop: () => h.desktop };
});
vi.mock("@/lib/connector-installed-signin", () => ({
  useInstalledConnectorSignIn: (onEnd: (end: Record<string, unknown>) => void) => {
    h.onEnd = onEnd;
    return { state: h.signInState, start: h.start, cancel: h.cancel };
  },
}));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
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
vi.mock("./propose-connector-dialog", () => ({
  ProposeConnectorDialog: (props: Recorded) => {
    h.dialog = props;
    return null;
  },
}));
vi.mock("./my-proposals", async () => {
  const { createElement } = await import("react");
  return {
    MyProposals: (props: Recorded) => {
      h.mine = props;
      return createElement("div", { "data-testid": "recorded-my-proposals" });
    },
  };
});

const SERVER = "7a1e2b3c-4d5e-4f60-8a71-0000000000e1";

function client(canConnect: boolean, connectors: MemberConnectorList["connectors"] = []): QueryClient {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  qc.setQueryData(queryKeys.me, { user: { id: SERVER } } as unknown as MeResponse);
  qc.setQueryData(connectorKeys.list, {
    connectors,
    oauth: { oauthAvailable: true },
    canConnect,
  } as unknown as MemberConnectorList);
  return qc;
}

function render(
  opts: { canConnect?: boolean; loaded?: boolean; connectors?: MemberConnectorList["connectors"] } = {},
): string {
  const qc = opts.loaded === false ? new QueryClient() : client(opts.canConnect ?? true, opts.connectors);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <ConnectionsSettings />
    </QueryClientProvider>,
  );
}

/** A recorded prop (a callback the component passed), failing the test when the component never rendered. */
function prop<T>(recorded: Record<string, unknown> | null, key: string): T {
  if (!recorded || !(key in recorded)) throw new Error(`nothing recorded as ${key}`);
  return recorded[key] as T;
}

function control(key: string): Recorded {
  const props = h.controls.get(key);
  if (!props) throw new Error(`no control recorded as ${key}`);
  return props;
}

const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ");

beforeEach(() => {
  h.search = "";
  h.controls.clear();
  h.sets.length = 0;
  h.seeds.clear();
  h.dialog = null;
  h.mine = null;
  h.installed = false;
  h.desktop = null;
  h.signInState = { kind: "idle" };
  h.start.mockReset();
  h.cancel.mockReset();
  h.onEnd = null;
  vi.unstubAllGlobals();
});

it("keeps the full Connections page open with Bots off until the last hosted account is removed", async () => {
  const qc = client(false);
  const id = "7a1e2b3c-4d5e-4f60-8a71-0000000000e2";
  qc.setQueryData(connectorKeys.shares, { shares: [] });
  qc.setQueryData(connectorKeys.list, {
    ...qc.getQueryData<MemberConnectorList>(connectorKeys.list),
    hostedAccounts: [{ id, serverId: SERVER, name: "Gmail", status: "connected", label: "Home" }],
  });
  let confirm!: ReturnType<typeof useDisconnect>["mutateAsync"];
  function Page() {
    confirm = useDisconnect().mutateAsync;
    return <ConnectionsPage />;
  }
  const renderPage = () =>
    renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <Page />
      </QueryClientProvider>,
    );
  const html = renderPage();
  expect(html).toContain('data-testid="connections-withdraw-only"');
  expect(html).not.toContain('id="advanced"');
  prop<() => void>(control(`connector-disconnect-${id}`), "onClick")();
  const target = h.sets.at(-1);
  expect(target).toMatchObject({ serverId: SERVER, accountIds: [id] });
  vi.mocked(api.del).mockResolvedValue({});
  await confirm(target as Parameters<typeof confirm>[0]);
  expect(api.del).toHaveBeenCalledExactlyOnceWith(
    `/api/v1/connectors/${SERVER}/accounts/${id}`,
    expect.anything(),
  );
  expect(renderPage()).toContain('data-testid="module-off"');
  qc.clear();
});

it("retries loading tools only for the eligible hosted account and refreshes its status", async () => {
  const qc = client(true);
  const account = {
    id: "7a1e2b3c-4d5e-4f60-8a71-0000000000e3",
    serverId: SERVER,
    name: "Gmail",
    status: "connected",
    label: "Work",
  };
  const list = qc.getQueryData<MemberConnectorList>(connectorKeys.list);
  const screen = (canConnect: boolean, retryProbe: boolean) => {
    qc.setQueryData(connectorKeys.list, {
      ...list,
      canConnect,
      hostedAccounts: [retryProbe ? { ...account, retryProbe: true } : account],
    });
    return renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <ConnectionsSettings />
      </QueryClientProvider>,
    );
  };
  expect(screen(false, true)).not.toContain("Retry loading tools");
  expect(screen(true, false)).not.toContain("Retry loading tools");
  expect(screen(true, true)).toContain("Retry loading tools");
  vi.mocked(api.post).mockResolvedValue(undefined);
  prop<() => void>(control(`connector-retry-tools-${account.id}`), "onClick")();
  await vi.waitFor(() => expect(qc.getQueryState(connectorKeys.list)?.isInvalidated).toBe(true));
  expect(api.post).toHaveBeenCalledExactlyOnceWith(
    `/api/v1/connectors/${SERVER}/accounts/${account.id}/probe`,
  );
  expect(h.controls.has(`connector-disconnect-${account.id}`)).toBe(true);
  qc.clear();
});

it("offers only withdrawal for each labeled personal hosted account after access is removed", () => {
  const qc = client(false);
  const hostedAccounts = ["Personal", "Studio"].map((label, i) => ({
    id: `7a1e2b3c-4d5e-4f60-8a71-0000000000e${i + 2}`,
    serverId: SERVER,
    name: "Gmail",
    status: "connected",
    label,
  }));
  qc.setQueryData(connectorKeys.list, {
    ...qc.getQueryData<MemberConnectorList>(connectorKeys.list),
    hostedAccounts,
  });
  const html = renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <ConnectionsSettings />
    </QueryClientProvider>,
  );
  expect(html).not.toContain("connections-empty");
  expect(html).not.toContain("connector-connect-");
  expect(html).not.toContain("connector-replace-");
  for (const account of hostedAccounts) {
    expect(text(html)).toContain(account.label);
    prop<() => void>(control(`connector-disconnect-${account.id}`), "onClick")();
    expect(h.sets.at(-1)).toMatchObject({
      name: "Gmail",
      label: account.label,
      serverId: SERVER,
      accountIds: [account.id],
    });
  }
});

it.each(["connected", "needs_reconnect", "not_connected"] as const)(
  "manages a %s API account here and leaves credentials to the chat card",
  (status) => {
    const html = render({
      connectors: [
        {
          api: true,
          name: "Items",
          safeName: "m0123abcd",
          serverId: SERVER,
          status,
          authMode: "per_member_secret",
          connectedAt: status === "not_connected" ? null : "2026-08-21T15:00:00.000Z",
          lastUsedAt: null,
          scopes: [],
          oauthStatus: null,
          secretHeaderName: null,
          secretHeaderPrefix: null,
          accountLabel: null,
          reconnectReason: null,
        },
      ],
    });
    expect(html).toContain("/connectors/" + SERVER);
    expect(html).not.toMatch(/data-testid="connector-(connect|reconnect|replace|add-key)-/);
    if (status !== "connected") expect(html).toContain("Ask your agent");
    if (status !== "not_connected") expect(html).toContain("connector-disconnect-" + SERVER);
  },
);

it("keeps inaccessible accounts visible for removal without offering a connection", () => {
  const html = render({
    connectors: [
      {
        name: "Billing",
        safeName: "billing",
        serverId: SERVER,
        status: "connected",
        authMode: "per_member_secret",
        connectedAt: "2026-08-21T15:00:00.000Z",
        lastUsedAt: null,
        scopes: [],
        oauthStatus: null,
        secretHeaderName: "Authorization",
        secretHeaderPrefix: "Bearer ",
        accountLabel: null,
        reconnectReason: null,
        accountCount: 2,
        usable: false,
      },
    ],
  });
  expect(html).toContain('data-status="not_available"');
  expect(html).toContain("Your 2 accounts are kept.");
  expect(html).toContain("/connectors/" + SERVER);
  expect(html).not.toContain("connector-connect-" + SERVER);
});

describe("ConnectionsSettings: Missing a service? (UI-SPEC § 7.1)", () => {
  it("Ana sees it after her accounts and the note, with Propose a connector; the dialog starts closed", () => {
    const out = render();
    expect(text(out)).toContain("Missing a service?");
    expect(text(out)).toContain("Propose an MCP server and an admin reviews it.");
    expect(out).toMatch(/<h2[^>]*>Missing a service\?<\/h2>/);
    expect(out.indexOf("Your accounts")).toBeLessThan(out.indexOf("Missing a service?"));
    expect(out.indexOf("Every use is")).toBeLessThan(out.indexOf("Missing a service?"));
    const button = control("propose-connector-button");
    expect(text(renderToStaticMarkup(button.children as never)).trim()).toBe("Propose a connector");
    expect(String(button.className)).toContain("w-full");
    expect(String(button.className)).toContain("sm:w-auto");
    expect(String(button.className)).toContain("max-lg:h-11");
    expect(button.variant).toBe("outline");
    expect(button.size).toBe("sm");
    expect(h.dialog?.open).toBe(false);
    expect(h.dialog?.mode).toEqual({ kind: "url" });
  });

  it("Propose a connector opens the Propose dialog in URL mode", () => {
    render();
    (control("propose-connector-button").onClick as () => void)();
    expect(h.sets).toContain("open");
    h.seeds.set("closed", "open");
    render();
    expect(h.dialog?.open).toBe(true);
    expect(h.dialog?.mode).toEqual({ kind: "url" });
  });

  it("sending closes the dialog and gives My proposals the new proposal as its focus", () => {
    h.seeds.set("closed", "open");
    render();
    expect(h.mine?.focusId ?? null).toBeNull();
    prop<(p: { id: string }) => void>(h.dialog, "onSent")({ id: "P9" });
    expect(h.sets).toContain("P9");
    expect(h.sets).toContain("closed");
    h.seeds.set("", "P9");
    const out = render();
    expect(h.mine?.focusId).toBe("P9");
    expect(h.dialog?.open).toBe(false);
    expect(out).toContain('data-testid="recorded-my-proposals"');
  });

  it("closing the dialog without sending keeps no focus", () => {
    h.seeds.set("closed", "open");
    render();
    prop<(open: boolean) => void>(h.dialog, "onOpenChange")(false);
    expect(h.sets).toEqual(["closed"]);
  });

  it("My proposals sits in #my-proposals under the block", () => {
    const out = render();
    const block = out.slice(out.indexOf("Missing a service?"));
    expect(block).toContain('id="my-proposals"');
    expect(block.indexOf('id="my-proposals"')).toBeLessThan(block.indexOf("recorded-my-proposals"));
  });

  it("the withdrawal view has no block, no button and no My proposals", () => {
    const out = render({ canConnect: false });
    expect(out).toContain('data-testid="connections-withdraw-only"');
    expect(text(out)).not.toContain("Missing a service?");
    expect(h.controls.has("propose-connector-button")).toBe(false);
    expect(h.mine).toBeNull();
    expect(h.dialog).toBeNull();
  });

  it("nothing shows before the list has loaded", () => {
    const out = render({ loaded: false });
    expect(text(out)).not.toContain("Missing a service?");
    expect(h.mine).toBeNull();
  });
});

describe("connectionsArrivalTargets (R17)", () => {
  const of = (search: string) => connectionsArrivalTargets(new URLSearchParams(search));

  it("?proposals=1 scrolls to My proposals; ?connector= keeps highlighting its row", () => {
    expect(of("proposals=1")).toEqual({ highlight: null, proposals: true });
    expect(of("connector=S1")).toEqual({ highlight: "S1", proposals: false });
    expect(of("connector=S1&proposals=1")).toEqual({ highlight: "S1", proposals: true });
    expect(of("proposals=0")).toEqual({ highlight: null, proposals: false });
  });

  it("today's rule: a sign-in return or a share link never highlights", () => {
    expect(of("error=denied&connector=S1").highlight).toBeNull();
    expect(of("connected=S1&connector=S1").highlight).toBeNull();
    expect(of("connector=S1&share=X").highlight).toBeNull();
    expect(of("").highlight).toBeNull();
  });
});

describe("connector sign-in in the installed desktop app (ADR-0116)", () => {
  const FLOW = "7a1e2b3c-4d5e-4f60-8a71-0000000000f1";
  const AUTHORIZE = "https://idp.example/authorize?state=s";
  const oauthConnector = {
    name: "CRM",
    safeName: "crm",
    serverId: SERVER,
    status: "not_connected",
    authMode: "per_member_oauth",
    connectedAt: null,
    lastUsedAt: null,
    scopes: [],
    oauthStatus: "ready",
    secretHeaderName: null,
    secretHeaderPrefix: null,
    accountLabel: null,
    reconnectReason: null,
    accountCount: 0,
    usable: true,
  } as unknown as MemberConnectorList["connectors"][number];
  const assign = vi.fn();
  const stubWindow = () => {
    assign.mockReset();
    vi.stubGlobal("window", { location: { origin: "http://localhost:3999", search: "", assign } });
  };
  const settle = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };

  it("finds accounts by name or personal label in a long list", () => {
    const connectors = Array.from({ length: 8 }, (_, i) => ({
      ...oauthConnector,
      serverId: SERVER.slice(0, -1) + i,
      name: "Source " + i,
      accountLabel: i === 2 ? "Team studio" : null,
    }));
    expect(render({ connectors })).toContain('aria-label="Search connections"');
    h.seeds.set(undefined, "studio");
    const html = render({ connectors });
    expect(html).toContain("Source 2");
    expect(html).not.toContain("Source 3");
    expect(html).toContain("1 of 8 connections");
  });

  it("shows the normal Connect button, never the browser hand-off", () => {
    h.installed = true;
    h.desktop = { isDesktop: true };
    const out = render({ connectors: [oauthConnector] });
    expect(text(out)).not.toContain("Connect in browser");
    expect(out).not.toContain(`connector-desktop-hint-${SERVER}`);
    expect(control(`connector-connect-${SERVER}`).children).toBe("Connect");
  });

  type Request = (loopback?: { port: number; flowToken: string }) => Promise<unknown>;
  const LOOPBACK = { port: 51234, flowToken: "T".repeat(43) };

  it("Connect hands the start to the installed sign-in, which sends main's loopback with it", async () => {
    h.installed = true;
    stubWindow();
    vi.mocked(api.post).mockResolvedValueOnce({ authorizeUrl: AUTHORIZE, flowId: FLOW });
    h.start.mockImplementationOnce(async (request: Request) => {
      await request(LOOPBACK);
      return "installed";
    });
    render({ connectors: [oauthConnector] });
    (control(`connector-connect-${SERVER}`).onClick as () => void)();
    await settle();
    expect(h.start).toHaveBeenCalledWith(expect.any(Function), SERVER);
    expect(api.post).toHaveBeenCalledWith(
      `/api/v1/connectors/${SERVER}/connect`,
      expect.objectContaining({ body: { loopback: LOOPBACK } }),
    );
    expect(assign).not.toHaveBeenCalled();
    expect(h.sets).toContain(null);
  });

  it("without a loopback the start goes out bare, and a refused start shows the error banner", async () => {
    h.installed = true;
    stubWindow();
    vi.mocked(api.post).mockResolvedValueOnce({ authorizeUrl: AUTHORIZE });
    h.start.mockImplementationOnce(async (request: Request) => {
      await request(undefined);
      return "browser";
    });
    render({ connectors: [oauthConnector] });
    (control(`connector-connect-${SERVER}`).onClick as () => void)();
    await settle();
    expect(vi.mocked(api.post).mock.calls.at(-1)?.[1]).not.toHaveProperty("body");
    h.start.mockImplementationOnce(async () => {
      throw new ApiRequestError(409, "wrong_auth_mode", "x");
    });
    (control(`connector-connect-${SERVER}`).onClick as () => void)();
    await settle();
    expect(h.sets).toContainEqual({ kind: "error", code: "wrong_auth_mode", serverId: SERVER });
  });

  it("while waiting, the row says so and Cancel stops it", () => {
    h.installed = true;
    h.signInState = { kind: "waiting", flowId: FLOW, subject: SERVER };
    const out = render({ connectors: [oauthConnector] });
    expect(text(out)).toContain("Waiting for your browser…");
    expect(out).toContain(`connector-waiting-${SERVER}`);
    expect(h.controls.has(`connector-connect-${SERVER}`)).toBe(false);
    const cancel = control(`connector-cancel-${SERVER}`);
    expect(cancel.children).toBe("Cancel");
    (cancel.onClick as () => void)();
    expect(h.cancel).toHaveBeenCalledTimes(1);
  });

  it("the sign-in's end shows the connected banner, or the error banner with its code", () => {
    h.installed = true;
    render({ connectors: [oauthConnector] });
    h.onEnd?.({ kind: "connected", serverId: SERVER, accountId: FLOW });
    expect(h.sets).toContainEqual({ kind: "success", serverId: SERVER, back: null });
    h.onEnd?.({ kind: "failed", code: "access_denied", subject: SERVER });
    expect(h.sets).toContainEqual({ kind: "error", code: "access_denied", serverId: SERVER });
  });

  it("a plain desktop window keeps the Connect in browser hand-off", () => {
    h.desktop = { isDesktop: true };
    stubWindow();
    const out = render({ connectors: [oauthConnector] });
    expect(text(out)).toContain("Connect in browser");
    expect(out).toContain(`/settings/connections?connect=${SERVER}`);
    expect(out).toContain(`connector-desktop-hint-${SERVER}`);
  });
});
