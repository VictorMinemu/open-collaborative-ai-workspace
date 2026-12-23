import { randomUUID } from "node:crypto";
import { type APIRequestContext, type Browser, expect, type Page } from "@playwright/test";
import type { FakeRestControl, FakeRestStats } from "../../infra/fake-model/fake-rest-api.mjs";
import {
  AgentChannelApiDraft,
  AgentChannelApiDraftResponse,
  type ApiDraftSource,
} from "../../packages/contracts/src/api-connector-draft";
import { AgentChannelConnectResponse } from "../../packages/contracts/src/connect";
import { ADMIN } from "../tests/env";
import { apiAs, BASE_URL, openAs, userIdOf } from "./actors";
import { clearMcpServers, FAKE_URL, openPersonalAgentChat } from "./bot-tools";
import { cardMessageId, connectCard, expectConnected, freshConnectAgent } from "./connect";
import type { CardActionPayload, FakeCellPlugin, MentionPayload } from "./fake-cell-plugin";
import { askAgent, controlledCell, replyAndFinish } from "./files-turns";
import { startFakeDevice } from "./work-zone-device";

export const SERVICE = "Fake Items";
export const FAKE_REST_BASE = `http://fake-rest:${new URL(FAKE_URL || "http://127.0.0.1:4291").port}/rest`;
const specUrl = FAKE_REST_BASE + "/openapi.json";
const wait = { timeout: 30000 };

async function control(options?: FakeRestControl): Promise<FakeRestStats> {
  expect(FAKE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
  const response = await fetch(
    FAKE_URL + "/rest/__control",
    options
      ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(options) }
      : {},
  );
  expect(response.status).toBe(200);
  return response.json();
}
export const fakeRest = {
  reset: () => control({ reset: true }),
  setKey: (key: string) => control({ key, auth: { kind: "api_key_header" } }),
  configure: control,
  stats: () => control(),
};

type ApiSpace = {
  page: Page;
  api: APIRequestContext;
  bot: { id: string; dmId: string };
  cell: FakeCellPlugin;
};
export async function apiSpace(browser: Browser, project: string) {
  const api = await apiAs(ADMIN);
  const cell = await controlledCell();
  const { page, context } = await openAs(browser, ADMIN, project);
  const close = async () => {
    await cell.stop();
    await context.close();
    await api.dispose();
  };
  try {
    await clearMcpServers(api);
    await fakeRest.reset();
    const bot = await freshConnectAgent(ADMIN, api, await userIdOf(api), "Atlas");
    await cell.ackAll();
    await openPersonalAgentChat(page, bot.id, bot.dmId);
    return { page, api, bot, cell, close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function requestDraft(space: ApiSpace, text: string) {
  const { api, cell, bot } = space;
  const turn = await askAgent(cell, api, bot.dmId, text);
  expect(turn.turn?.tools).toEqual(expect.arrayContaining(["ocw_connect", "ocw_api_draft"]));
  const answer = await cell.request("POST", "/connect", {
    agentId: bot.id,
    eventId: turn.eventId,
    service: SERVICE,
    for: { kind: "me" },
    language: "en",
  });
  expect(answer.status).toBe(200);
  const start = AgentChannelConnectResponse.parse(answer.body);
  if (!start.ok || start.outcome !== "has_api")
    throw Error("Unexpected connect answer: " + (start.ok ? start.outcome : start.code));
  expect(start.sentence).toContain("ocw_api_draft");
  return { turn, request: start.requestId };
}
async function draft(
  cell: FakeCellPlugin,
  turn: MentionPayload,
  target: { request: string } | { connector: string },
  source: ApiDraftSource,
) {
  expect(turn.turn?.tools).toContain("ocw_api_draft");
  const body = AgentChannelApiDraft.parse({
    ...target,
    source,
    language: "en",
    eventId: turn.eventId,
    agentId: turn.agent.id,
  });
  const response = await cell.request("POST", "/connectors/api-draft", body);
  expect(response.status).toBe(200);
  return AgentChannelApiDraftResponse.parse(response.body);
}

export async function scriptApiDraftTurn(space: ApiSpace) {
  const { turn, request } = await requestDraft(space, "Fake Items no tiene MCP pero tiene API, conéctalo");
  const source = { kind: "openapi", url: specUrl } as const;
  const index = await draft(space.cell, turn, { request }, { ...source, mode: "index" });
  if (index.status !== "index")
    throw Error("Index failed: " + (index.status === "refused" ? index.code : index.status));
  const list = "GET /v1/items";
  const include = [list, "GET /v1/items/{id}", "POST /v1/items"];
  expect(index.operations.map((r) => r.key)).toEqual(expect.arrayContaining(include));
  const posted = await draft(
    space.cell,
    turn,
    { request },
    {
      ...source,
      mode: "include",
      include,
      names: { [list]: "list_items", "GET /v1/items/{id}": "get_item", "POST /v1/items": "create_item" },
      keyCheck: list,
    },
  );
  expect(posted).toMatchObject({ status: "card_posted", tools: 3 });
  await replyAndFinish(space.cell, turn, "Please check these actions and connect on the card.");
  const card = await connectCard(space.page);
  await expect(card.getByTestId("connect-card")).toHaveAttribute("data-widget", "secret", wait);
  return { card, request, index, posted };
}

export async function scriptHostileDraftTurn(space: ApiSpace, kind: "secret" | "host") {
  const { turn, request } = await requestDraft(space, "Draft a connection for Fake Items");
  const answer = await draft(
    space.cell,
    turn,
    { request },
    {
      kind: "definition",
      definition: {
        format: "ocw.api-connector/1",
        name: SERVICE,
        baseUrl: kind === "host" ? "http://api.example.com" : FAKE_REST_BASE,
        auth: { kind: "api_key_header", header: "X-Api-Key" },
        tools: [
          {
            name: "list_items",
            method: "GET",
            pathTemplate: "/v1/items",
            readOnly: true,
            description: kind === "secret" ? "sk-" + "x".repeat(32) : "List items",
            inputSchema: { type: "object", properties: {} },
          },
        ],
      },
    },
  );
  if (answer.status !== "refused") throw Error("Unexpectedly accepted an unsafe draft");
  await replyAndFinish(space.cell, turn, answer.sentence);
  return answer;
}

export async function scriptEditTurn(space: ApiSpace, connector: string) {
  const { cell, bot, api } = space;
  const turn = await askAgent(cell, api, bot.dmId, "Add a delete item action to Fake Items.");
  const current = await draft(cell, turn, { connector }, { kind: "current" });
  if (current.status !== "current") throw Error("Missing the saved definition");
  const def = current.definition;
  const get = def.tools.find((t) => t.name === "get_item");
  if (!get) throw Error("No get_item");
  const deletion = {
    ...get,
    name: "delete_item",
    description: "Delete one item",
    title: "delete_item",
    method: "DELETE",
    readOnly: false,
  };
  const posted = await draft(
    cell,
    turn,
    { connector },
    { kind: "definition", definition: { ...def, tools: [...def.tools, deletion] } },
  );
  expect(posted).toMatchObject({ status: "card_posted", tools: 4 });
  await replyAndFinish(cell, turn, "Please check the update.");
  return posted;
}

export async function approvedAction(space: ApiSpace, messageId: string) {
  const event = await space.cell.waitFor(
    (e) =>
      e.type === "agent.card_action.v1" &&
      (e.data as unknown as CardActionPayload).cardAction.messageId === messageId,
    wait.timeout,
  );
  const action = event.data as unknown as CardActionPayload;
  expect(action.agent.id).toBe(space.bot.id);
  expect(action.cardAction.outcome).toBe("approved");
  return action;
}
export async function saveApiDraft(space: ApiSpace) {
  const card = await connectCard(space.page);
  const messageId = await cardMessageId(card);
  const key = "fake-rest-" + randomUUID();
  await fakeRest.setKey(key);
  // No trace, video or automatic capture. Only the empty form is attached to the report.
  await card.getByTestId("connect-secret-field").fill(key);
  await card.getByTestId("connect-secret-submit").click();
  await expectConnected(space.page, SERVICE, "en");
  const continued = await approvedAction(space, messageId);
  await replyAndFinish(space.cell, continued, "Connected.");
  const listed = await space.api.get("/api/v1/mcp-servers");
  expect(listed.ok()).toBe(true);
  const { servers } = (await listed.json()) as {
    servers: Array<{ id: string; safeName: string; name: string }>;
  };
  const server = servers.find((s) => s.name === SERVICE);
  if (!server) throw Error("Missing the saved API connection");
  const exposed = JSON.stringify([servers, await fakeRest.stats(), await space.page.content()]).includes(key);
  expect(exposed).toBe(false);
  return server;
}
export async function apiCall(
  space: ApiSpace,
  turn: MentionPayload,
  connector: string,
  tool: string,
  args: Record<string, unknown>,
  toolCallId = randomUUID(),
) {
  expect(turn.turn?.tools).toContain(connector + "__" + tool);
  return space.cell.request<{ content?: string; error?: { code: string } }>("POST", "/connectors/call", {
    agentId: space.bot.id,
    eventId: turn.eventId,
    connector,
    tool,
    arguments: args,
    toolCallId,
  });
}
export async function startApiWorkSession(page: Page, api: APIRequestContext, { mode }: { mode: "default" }) {
  const device = await startFakeDevice(api, {
    name: "Items workstation",
    projectName: "items-" + randomUUID().slice(0, 8),
    connectorPeer: true,
  });
  try {
    const runtime = device.runtime;
    if (!runtime) throw Error("Missing connector peer");
    const started = await api.post("/api/v1/work-sessions", {
      data: { projectId: device.projectId, runtime: "claude-code", permissionMode: mode, title: "Inventory" },
    });
    expect(started.ok()).toBe(true);
    const { id } = (await started.json()) as { id: string };
    await page.goto(BASE_URL + "/work-zone/" + id);
    await expect(page.getByTestId("session-view")).toHaveAttribute("data-status", "idle", wait);
    await page.getByTestId("composer").fill("Check our items and add one.");
    await page.getByTestId("send-prompt").click();
    const prompt = await runtime.turn(id);
    const grant = prompt.connectors;
    if (!grant) throw Error("Missing the API grant");
    expect(JSON.stringify(grant)).not.toContain("fake-rest");
    return { id, runtime, grant, stop: () => device.stop() };
  } catch (error) {
    await device.stop();
    throw error;
  }
}
export function workZoneApiCall(
  session: Awaited<ReturnType<typeof startApiWorkSession>>,
  tool: "list_items" | "create_item",
  args: Record<string, unknown> = {},
) {
  const title = new RegExp("Fake Items · " + tool + "$", "u");
  expect(session.grant.tools.find((t) => title.test(t.title))?.name).toMatch(/^[a-z0-9_-]+$/u);
  return session.runtime.call(session.id, title, args);
}
