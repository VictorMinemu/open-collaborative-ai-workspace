import { ConnectorAccountCreate, ConnectorAccountReconnect, type ConnectorSheet } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as ConfigModule from "@/lib/config";
import { AccountsSection, accountRequestBody } from "./accounts-section";

/** ADR-0115: which sign-in entry points the connector page offers in each client (rendered to static markup). */

const h = vi.hoisted(() => ({ installed: false, desktop: null as Record<string, unknown> | null }));

vi.mock("@/lib/config", async (importOriginal) => {
  const actual = await importOriginal<typeof ConfigModule>();
  const base = actual.getRuntimeConfig();
  return { ...actual, getRuntimeConfig: () => (h.installed ? { ...base, workspace: {} } : base) };
});
vi.mock("@/lib/desktop", () => ({ useDesktop: () => h.desktop }));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));

const SERVER = "7a1e2b3c-4d5e-4f60-8a71-0000000000e1";

const sheet = (status: "connected" | "needs_reconnect") =>
  ({
    server: { id: SERVER, name: "CRM", mode: "per_member_oauth", accountChoice: "default" },
    usable: true,
    accounts: [
      {
        id: "7a1e2b3c-4d5e-4f60-8a71-0000000000a1",
        label: "Work",
        isDefault: true,
        status,
        accountLabel: null,
        createdAt: "2026-12-01T10:00:00.000Z",
      },
    ],
  }) as unknown as ConnectorSheet;

const render = (s: ConnectorSheet) =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <AccountsSection sheet={s} />
    </QueryClientProvider>,
  );

beforeEach(() => {
  h.installed = false;
  h.desktop = null;
});

describe("connector accounts in the desktop app", () => {
  it("the installed workspace adds and reconnects in place, with no browser hand-off", () => {
    h.installed = true;
    h.desktop = { isDesktop: true };
    const out = render(sheet("needs_reconnect"));
    expect(out).not.toContain("Connect in browser");
    expect(out).toContain('data-testid="account-add"');
    expect(out).toContain('data-testid="connector-reconnect"');
  });

  it("a plain desktop window keeps the browser hand-off links", () => {
    h.desktop = { isDesktop: true };
    const out = render(sheet("needs_reconnect"));
    expect(out).toContain("Connect in browser");
    expect(out).not.toContain('data-testid="account-add"');
    expect(out).not.toContain('data-testid="connector-reconnect"');
  });

  it("the web keeps its dialog actions", () => {
    const out = render(sheet("connected"));
    expect(out).toContain('data-testid="account-add"');
    expect(out).not.toContain("Connect in browser");
  });
});

describe("the add and reconnect bodies", () => {
  const loopback = { port: 51234, flowToken: "T".repeat(43) };
  it("carry main's loopback for an installed sign-in, and only what the API accepts", () => {
    const add = accountRequestBody({ add: true, label: "Work", loopback });
    expect(add).toEqual({ label: "Work", loopback });
    expect(ConnectorAccountCreate.safeParse(add).success).toBe(true);
    const reconnect = accountRequestBody({ add: false, label: "Work", loopback });
    expect(reconnect).toEqual({ loopback });
    expect(ConnectorAccountReconnect.safeParse(reconnect).success).toBe(true);
    // The web (no loopback) and a key connector send what they always sent.
    expect(accountRequestBody({ add: true, label: "Work" })).toEqual({ label: "Work" });
    expect(accountRequestBody({ add: false, label: "Work", secret: "k" })).toEqual({ secret: "k" });
  });
});
