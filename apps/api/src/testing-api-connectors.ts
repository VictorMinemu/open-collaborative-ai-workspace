import { randomUUID } from "node:crypto";
import { API_CONNECTOR_FORMAT, type ApiAuth, ApiConnectorDefinition } from "@ocw/contracts";
import { vi } from "vitest";
import { createFakeRestApi, type FakeRestControl } from "../../../infra/fake-model/fake-rest-api.mjs";
import {
  createApiConnectorServer,
  createApiConnectorVersion,
  pinAccountVersion,
  storeConnection,
} from "./modules/connectors";
import { finishFixtureTurns } from "./testing";
import { type Json, ok, type Res, startConnectorsStack } from "./testing-connectors";

export const API_CELL_TOKEN = "ocw-test-api-cell-token-0123456789abcdef";
export async function startApiConnectorsStack(opts: { env?: Record<string, string> } = {}) {
  const fakeRest = createFakeRestApi();
  let wellKnownRequests = 0;
  const s = await startConnectorsStack({
    env: {
      OCW_CELL_TOKEN: API_CELL_TOKEN,
      OCW_EGRESS_TEST_HOSTS: "fake-mcp=127.0.0.1,fake-rest=127.0.0.1",
      ...opts.env,
    },
    mount: () => ({
      handle(req, res, url) {
        if (url.pathname.startsWith("/.well-known/")) wellKnownRequests++;
        // The existing OAuth fake requires this exact resource. Mount our REST handlers below it too.
        if (url.pathname.startsWith("/mcp-oauth/mcp/v1/"))
          url.pathname = url.pathname.replace("/mcp-oauth/mcp/", "/rest/");
        return fakeRest.handle(req, res, url);
      },
      env: {},
    }),
  });
  const next = globalThis.fetch;
  vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
    const href = input instanceof Request ? input.url : String(input);
    if (new URL(href).hostname === "fake-rest") {
      s.globalFakeCalls.push("fake-rest");
      throw new Error("REST call skipped egress");
    }
    return next(input, init);
  });
  return {
    ...s,
    fakeRestBase: `http://fake-rest:${s.fakePort}/rest`,
    fakeRest,
    wellKnownRequests: () => wellKnownRequests,
  };
}
export type ApiConnectorsStack = Awaited<ReturnType<typeof startApiConnectorsStack>>;
export function fakeItemsDefinition(
  baseUrl: string,
  auth: ApiAuth = { kind: "api_key_header", header: "X-Api-Key" },
) {
  const inputSchema = { type: "object", properties: {} };
  const item = (name: string) => ({
    type: "object",
    properties: { [name]: { type: "string" } },
    required: [name],
  });
  return ApiConnectorDefinition.parse({
    format: API_CONNECTOR_FORMAT,
    name: "Fake Items",
    baseUrl,
    auth,
    tools: [
      {
        name: "list_items",
        description: "List items",
        method: "GET",
        pathTemplate: "/v1/items",
        inputSchema,
        readOnly: true,
      },
      {
        name: "get_item",
        description: "Read item",
        method: "GET",
        pathTemplate: "/v1/items/{id}",
        inputSchema: item("id"),
        readOnly: true,
      },
      {
        name: "create_item",
        description: "Create item",
        method: "POST",
        pathTemplate: "/v1/items",
        inputSchema: item("name"),
        body: ["name"],
        readOnly: false,
      },
      {
        name: "echo_auth",
        description: "Check the account",
        method: "GET",
        pathTemplate: "/v1/echo-auth",
        inputSchema,
        readOnly: true,
      },
    ],
  });
}
export function configureFake(s: ApiConnectorsStack, opts: FakeRestControl) {
  return s.fakeRest.configure(opts);
}
export async function seedApiConnector(
  s: ApiConnectorsStack,
  {
    owner,
    definition,
    key = randomUUID() as string,
  }: { owner: string; definition: ApiConnectorDefinition; key?: string },
) {
  const { core } = s.stack.built;
  const ctx = { organizationId: s.orgA, userId: owner };
  const versionInput = {
    origin: "editor" as const,
    outsideContent: false,
    source: null,
    authorUserId: owner,
    authorAgentId: null,
  };
  const { server, version, accountId } = await core.db.withTenant(ctx, async (tx) => {
    const server = await createApiConnectorServer(tx, {
      name: definition.name,
      baseUrl: definition.baseUrl,
      authMode: "per_member_secret",
      createdBy: owner,
    });
    const version = await createApiConnectorVersion(
      tx,
      { ...versionInput, serverId: server.id, definition },
      core,
    );
    const account = await storeConnection(tx, core, {
      serverId: server.id,
      userId: owner,
      bundle: { kind: "secret", value: key, serverUrl: definition.baseUrl },
    });
    await pinAccountVersion(tx, { accountId: account.id, versionId: version.id }, core);
    return { server, version, accountId: account.id };
  });
  const publish = (next: ApiConnectorDefinition) =>
    core.db.withTenant(ctx, (tx) =>
      createApiConnectorVersion(tx, { ...versionInput, serverId: server.id, definition: next }, core),
    );
  const auth = definition.auth;
  if (auth.kind !== "oauth_company_app")
    s.fakeRest.configure({
      key,
      auth: {
        kind: auth.kind,
        ...(auth.kind === "api_key_header" && auth.prefix ? { prefix: auth.prefix } : {}),
      },
    });
  return { server, accountId, version, key, publish };
}

export async function apiCell(s: ApiConnectorsStack, path: string, body: unknown): Promise<Res> {
  const res = await fetch(s.stack.baseUrl + "/agent-channel/v1" + path, {
    method: "POST",
    headers: { authorization: `Bearer ${API_CELL_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Json };
}
export async function apiBot(
  s: ApiConnectorsStack,
  server: { id: string; safeName: string },
  names: string[],
) {
  const made = await ok(s.victor.request("POST", "/api/v1/agents/personal", { name: "Items" }));
  const agentId = made.agent.id;
  const dm = made.dmId;
  await s.su.query("update app.agents set status='ready' where id=$1", [agentId]);
  await ok(
    s.victor.request("PATCH", `/api/v1/agents/${agentId}/capabilities`, {
      tools: names.map((tool) => ({
        sourceKind: "mcp",
        sourceId: server.id,
        tool: `${server.safeName}__${tool}`,
      })),
    }),
  );
  async function turn() {
    await finishFixtureTurns(s.stack, s.su, dm);
    const msg = await ok(
      s.victor.request("POST", `/api/v1/conversations/${dm}/messages`, { body: "Check items" }),
    );
    const result = await s.su.query(
      "select payload from app.stream_events where stream_id=$1 and type='agent.mention.v1' and payload->'message'->>'id'=$2 and payload->'agent'->>'id'=$3",
      [`cell:${s.orgA}`, msg.id, agentId],
    );
    const ev = result.rows[0].payload;
    return { eventId: ev.eventId as string, tools: ev.turn.tools as string[], toolFlags: ev.turn.toolFlags };
  }
  function call(eventId: string, tool: string, args: Record<string, unknown>, toolCallId?: string) {
    return apiCell(s, "/connectors/call", {
      eventId,
      agentId,
      connector: server.safeName,
      tool,
      arguments: args,
      toolCallId,
    });
  }
  return { agentId, dm, turn, call };
}
export async function approveApiCall(s: ApiConnectorsStack, id: string): Promise<string> {
  const row = (
    await s.su.query("select action_hash,card_message_id from app.approval_requests where id=$1", [id])
  ).rows[0];
  await ok(
    s.victor.request("POST", `/api/v1/approvals/${id}/decision`, {
      outcome: "approved",
      actionHash: row.action_hash,
    }),
  );
  const [event] = (
    await s.su.query(
      "select payload from app.stream_events where stream_id=$1 and type='agent.card_action.v1' and payload->'cardAction'->>'messageId'=$2",
      [`cell:${s.orgA}`, row.card_message_id],
    )
  ).rows;
  return event.payload.eventId;
}
