import type { ConnectorSheet } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ApiRequestError } from "@/lib/api";
import { AccountsSection, nextDefault } from "./accounts-section";
import { botToolLevel, connectorStatus } from "./connector-page";
import { modeOptions, noteProblem } from "./connector-rules";

describe("a connector belongs to its viewer", () => {
  it("shows the same private reads as the assistant's tool editor", () => {
    const read = { granted: true, sideEffecting: false };
    const write = { granted: false, sideEffecting: true };
    expect(botToolLevel([read, write])).toEqual({ level: "read", on: 1, total: 2 });
    expect(botToolLevel([read])).toMatchObject({ level: "read" });
    expect(botToolLevel([write])).toMatchObject({ level: "off" });
    expect(botToolLevel([read, { ...write, granted: true }])).toMatchObject({ level: "all" });
  });
  it("keeps API account management and sends reconnection back to chat", () => {
    const sheet: ConnectorSheet = {
      server: {
        api: true,
        id: "one",
        name: "Items",
        safeName: "m0123abcd",
        status: "ready",
        enabled: true,
        host: "items.test",
        mode: "per_member_oauth",
        checkedAt: null,
        accountChoice: "default",
      },
      accounts: [
        {
          id: "account",
          label: "Mine",
          accountLabel: null,
          status: "needs_reconnect",
          isDefault: true,
          createdAt: "2026-12-01T00:00:00Z",
          scopes: [],
          lastUsedAt: null,
        },
      ],
      usable: true,
      bots: [],
      tools: [],
      modes: [],
      notes: null,
    };
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <AccountsSection sheet={sheet} />
      </QueryClientProvider>,
    );
    expect(html).toContain('data-testid="account-menu"');
    expect(html).not.toContain('data-testid="account-add"');
    expect(html).not.toContain('data-testid="connector-reconnect"');
    expect(html).toContain("Ask your agent");
  });
  it("gives the viewer’s current audience precedence over saved connection or reconnect status", () => {
    const ready = { status: "ready", enabled: true } as const;
    expect(connectorStatus(false, ready, [])).toBe("Not available");
    expect(connectorStatus(false, ready, [{ status: "needs_reconnect" }])).toBe("Not available");
    expect(connectorStatus(true, ready, [{ status: "connected" }])).toBe("Working");
    expect(connectorStatus(true, ready, [{ status: "needs_reconnect" }])).toBe("Needs reconnecting");
    expect(connectorStatus(true, { ...ready, enabled: false }, [])).toBe("Turned off");
  });
  it("only offers choices stricter than the remaining policies", () => {
    expect(modeOptions("never").map((o) => o.value)).toEqual(["inherit", "when_tainted", "always"]);
    expect(modeOptions("when_tainted").map((o) => o.value)).toEqual(["inherit", "always"]);
    expect(modeOptions("always").map((o) => o.value)).toEqual(["inherit"]);
  });
  it("explains which remaining account is the oldest", () => {
    const accounts = [
      { id: "x", createdAt: "2026-10-04" },
      { id: "z", createdAt: "2026-10-01" },
      { id: "y", createdAt: "2026-10-02" },
    ];
    expect(nextDefault(accounts, "z")?.id).toBe("y");
    expect(accounts[0]?.id).toBe("x");
  });
  it("never repeats a secret or arbitrary error body", () => {
    const error = new ApiRequestError(422, "notes_secret", "sensitive");
    expect(noteProblem(error)).toBe("Notes can't contain passwords or keys. Remove it and save again.");
    expect(noteProblem(new Error("sensitive"))).not.toContain("sensitive");
  });
});
