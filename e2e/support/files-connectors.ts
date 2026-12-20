import { type APIRequestContext, expect } from "@playwright/test";
import type { ConnectorAccount, ConnectorSheet } from "../../packages/contracts/src/connectors";
import type { McpServer } from "../../packages/contracts/src/mcp";
import { FAKE_MCP_HOST } from "./bot-tools";
import type { FakeCellPlugin, MentionPayload } from "./fake-cell-plugin";
import { grantErp } from "./watched";

export const ledgerTools = [
  "list_invoices",
  "get_invoice",
  "create_invoice",
  "send_invoice",
  "delete_invoice",
];
export const ledgerURL = "http://" + FAKE_MCP_HOST + "/ledger/mcp";
export const ledgerAccount = { Home: "faw-demo-2701", Work: "faw-demo-8844" } as const;

export async function registerLedger(
  admin: APIRequestContext,
  name: string,
  accountChoice: "ask" | "default" = "default",
  userId?: string,
): Promise<McpServer> {
  const created = await admin.post("/api/v1/mcp-servers", {
    data: {
      name,
      transport: "streamable-http",
      url: ledgerURL,
      authMode: "per_member_secret",
      memberHeaderName: "Authorization",
      memberHeaderPrefix: "Bearer ",
      personalAllowed: true,
      accountChoice,
      ...(userId ? { audience: { kind: "user", userId } } : {}),
    },
  });
  expect(created.ok(), await created.text()).toBeTruthy();
  return created.json();
}

export async function connectLedger(
  api: APIRequestContext,
  id: string,
  label: keyof typeof ledgerAccount,
): Promise<ConnectorAccount> {
  const created = await api.post("/api/v1/connectors/" + id + "/accounts", {
    data: { label, secret: ledgerAccount[label] },
  });
  expect(created.status(), "connect " + label).toBe(200);
  return (await created.json()).account;
}

export async function connectorDetails(api: APIRequestContext, id: string): Promise<ConnectorSheet> {
  const res = await api.get("/api/v1/connectors/" + id);
  expect(res.ok(), "read connector: " + res.status()).toBeTruthy();
  return res.json();
}

/** The first key probes the real fake MCP. No pre-seeded capabilities, account rows or canned HTTP responses. */
export async function ledgerFor(
  space: { api: APIRequestContext; admin: APIRequestContext; userId: string; bot: { id: string } },
  title: string,
  opts: { both?: boolean; choice?: "ask" | "default"; shared?: boolean } = {},
) {
  const server = await registerLedger(
    space.admin,
    title,
    opts.choice,
    opts.shared ? undefined : space.userId,
  );
  const home = await connectLedger(space.api, server.id, "Home");
  const work = opts.both ? await connectLedger(space.api, server.id, "Work") : null;
  const details = await connectorDetails(space.api, server.id);
  expect(details.tools.map((t) => t.name).sort()).toEqual([...ledgerTools].sort());
  await grantErp(space.api, space.bot.id, server, ["list_invoices", "get_invoice", "create_invoice"]);
  return { server, home, work };
}

export async function askBeforeCreating(api: APIRequestContext, server: McpServer) {
  const rule = await api.post("/api/v1/tool-approval-policies", {
    data: {
      scope: "me",
      toolPattern: server.safeName + "__create_invoice",
      mode: "always",
      approverKind: "requester",
    },
  });
  expect(rule.status(), await rule.text()).toBe(201);
}

export function ledgerCall(
  cell: FakeCellPlugin,
  turn: MentionPayload,
  server: McpServer,
  tool: "list_invoices" | "get_invoice" | "create_invoice",
  reference: string,
  account?: string,
) {
  return cell.request<{ content?: string; error?: { code: string; details?: unknown } }>(
    "POST",
    "/connectors/call",
    {
      agentId: turn.agent.id,
      eventId: turn.eventId,
      connector: server.safeName,
      tool,
      account,
      arguments: { reference },
      toolCallId: tool + "-" + reference,
    },
  );
}
