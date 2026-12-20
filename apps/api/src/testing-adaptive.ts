import { randomUUID } from "node:crypto";
import {
  AdaptiveCandidates,
  AdaptiveDisclosure,
  AdaptiveEnrollmentRequest,
  adaptiveEnrollmentChoices,
  McpServer,
  privateAction,
} from "@ocw/contracts";
import { afterAll, beforeAll, expect } from "vitest";
import { type FakeModel, startFakeModel } from "./testing-ai";
import { delegatedEvent, ownDelegationBot, privateChange } from "./testing-delegation";
import {
  CELL_TOKEN,
  type Fixture,
  ok,
  startToolApprovalFixture,
  stopToolApprovalFixture,
} from "./testing-tool-approvals";

export const adaptivePath = "/api/v1/adaptive";
export function adaptiveFixture() {
  let fixture: Fixture, fake: FakeModel;
  const testHost = "fake-inventory";
  const url = (name: string) => `${fake.baseUrl.replace("127.0.0.1", testHost)}/inventory/${name}/mcp`;
  beforeAll(async () => {
    fake = await startFakeModel();
    fixture = await startToolApprovalFixture(testHost, [url("a"), url("b")]);
  }, 180000);
  afterAll(async () => {
    if (fixture) await stopToolApprovalFixture(fixture);
    await fake?.stop();
  });
  return () => ({
    ...fixture,
    url,
    stats: async (name = "a") => {
      const response = await fetch(`${fake.baseUrl}/inventory/${name}/stats`);
      const data = (await response.json()) as { calls: number };
      return data.calls;
    },
  });
}
export type AdaptiveFixture = ReturnType<ReturnType<typeof adaptiveFixture>>;
export const inventoryRequest = (f: AdaptiveFixture, name = "a") => ({
  name: `Warehouse ${name.toUpperCase()}`,
  authMode: "inventory_public",
  transport: "streamable-http",
  url: f.url(name),
  orgEnabled: true,
  personalAllowed: true,
  trustedChaining: false,
});
export async function installInventory(f: AdaptiveFixture, name = "a") {
  const response = await f.victor.request("POST", "/api/v1/mcp-servers", inventoryRequest(f, name));
  expect(response.status, JSON.stringify(response.body?.error)).toBe(200);
  const server = McpServer.parse(response.body);
  expect(server.status).toBe("ready");
  expect(server.tools).toMatchObject([
    { name: "read_record", openclawName: `${server.safeName}__read_record` },
  ]);
  return server;
}
export async function inventoryBot(f: AdaptiveFixture, server: McpServer) {
  const bot = await ownDelegationBot(f, f.sam);
  const tool = `${server.safeName}__read_record`;
  await ok(
    f.sam.request("PATCH", `/api/v1/agents/${bot.agentId}/capabilities`, {
      tools: [{ sourceKind: "mcp", sourceId: server.id, tool }],
    }),
  );
  return { ...bot, tool };
}

export async function prepareLookup(f: AdaptiveFixture, recordId = 17, name = "a") {
  const server = await installInventory(f, name);
  const bot = await inventoryBot(f, server);
  const selected = {
    agentId: bot.agentId,
    installationId: server.id,
    descriptor: "inventory_availability",
    arguments: { id: recordId },
  };
  const nominate = await ok(f.sam.request("POST", `${adaptivePath}/nominate`, selected));
  const choices = AdaptiveCandidates.parse(await ok(f.victor.request("GET", `${adaptivePath}/review`)));
  const candidate = choices.items.find((c) => c.nominationId === nominate.nominationId);
  if (!candidate) throw new Error("No submitted lookup");
  const input = AdaptiveEnrollmentRequest.parse({
    ...selected,
    nominationId: candidate.nominationId,
    revision: candidate.revision,
    commitment: candidate.commitment,
    requesterId: f.samId,
    reviewers: [f.martaId, f.luisId],
  });
  const proof = await privateChange(
    f.victor,
    await privateAction("adaptive.enroll", f.orgA, input.revision, adaptiveEnrollmentChoices(input)),
  );
  const disclosure = AdaptiveDisclosure.parse(
    await ok(f.victor.request("POST", `${adaptivePath}/enroll`, input, proof)),
  );
  const consent = async () =>
    AdaptiveDisclosure.parse(
      await ok(
        f.sam.request("POST", `${adaptivePath}/consent`, {
          ruleId: disclosure.ruleId,
          revision: disclosure.revision,
          commitment: disclosure.commitment,
          acknowledged: true,
        }),
      ),
    );
  const next = async () => (await delegatedEvent(f, { ...bot, owner: { client: f.sam } })).eventId;
  const call = async (eventId: string, details: Record<string, unknown> = {}) => {
    const response = await fetch(`${f.stack.baseUrl}/agent-channel/v1/connectors/call`, {
      method: "POST",
      headers: { authorization: `Bearer ${CELL_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({
        eventId,
        agentId: bot.agentId,
        connector: server.safeName,
        tool: "read_record",
        arguments: { id: recordId },
        toolCallId: randomUUID(),
        ...details,
      }),
    });
    const data = (await response.json()) as { error?: { code: string }; text?: string };
    return { status: response.status, code: data.error?.code, data };
  };
  const request = async (eventId: string) => {
    const [request] = (
      await f.su.query<{ id: string; action_hash: string; card_message_id: string }>(
        "select id,action_hash,card_message_id from app.approval_requests where event_id=$1 and kind='tool.call'",
        [eventId],
      )
    ).rows;
    if (!request) throw new Error("No approval request for owner event");
    return request;
  };
  const returned = async (card: string) => {
    const [turn] = (
      await f.su.query<{ event_id: string }>(
        "select event_id from app.agent_turns where message_id=$1 and user_id=$2 and agent_id=$3",
        [card, f.samId, bot.agentId],
      )
    ).rows;
    if (!turn) throw new Error("No returned owner turn");
    return turn.event_id;
  };
  return { ...bot, ruleId: disclosure.ruleId, server, recordId, next, call, consent, request, returned };
}
