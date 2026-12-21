import { randomUUID } from "node:crypto";
import { BUILTIN_TOOLS } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { exampleMission } from "../../testing-missions";
import { type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";

/**
 * OCW-010: `POST /agent-channel/v1/missions/propose` (`ocw_mission_propose`) from a person's personal agent in its
 * agent chat. A proposal the API cannot make any more (the agent was disabled, the chat archived, after the turn was
 * delivered) is a closed refusal recorded as one denied claim, never a bare 404 that the cell could only report as
 * "This check was interrupted." The same request again answers the same mission with one review link.
 */

let s: SandboxStack;
let novaId: string;
let chatId: string;
const TOOL = BUILTIN_TOOLS.missionPropose;

beforeAll(async () => {
  s = await startSandboxStack();
  const nova = await ok(s.sam.request("POST", "/api/v1/agents/personal", { name: "Nova" }) as Promise<Res>);
  novaId = nova.agent.id;
  expect((await s.cell(`/agents/${novaId}/status`, { status: "ready" })).status).toBe(200);
  chatId = (
    await ok(
      s.sam.request("POST", `/api/v1/agents/${novaId}/chats`, { body: "Plan with me" }) as Promise<Res>,
    )
  ).chat.id;
}, 240_000);
afterAll(async () => {
  await s?.stop();
});

const turn = async (): Promise<Json> => {
  await s.su.query("delete from app.agent_usage_daily");
  const ev = (await s.turnOf(s.sam, chatId, novaId, { body: `plan ${randomUUID().slice(0, 6)}` })) as Json;
  expect(ev.turn.tools).toContain(TOOL);
  return ev;
};
const propose = (ev: Json, requestId = randomUUID(), plan = exampleMission()) =>
  s.cell("/missions/propose", { eventId: ev.eventId, agentId: novaId, requestId, plan });
const missionsOf = async (eventId: string) =>
  (await s.su.query("select id from app.missions where proposed_by_event_id = $1", [eventId])).rows;
const claimsOf = async (eventId: string) =>
  (
    await s.su.query(
      "select decision, reason from app.agent_tool_calls where event_id = $1 and tool = $2 order by created_at",
      [eventId, TOOL],
    )
  ).rows;

it("proposes in the agent chat; the same request again answers the same mission with one review link", async () => {
  const ev = await turn();
  const requestId = randomUUID();
  const plan = exampleMission();
  const first = await ok(propose(ev, requestId, plan));
  expect(first).toMatchObject({ ok: true, version: 1 });
  expect(await ok(propose(ev, requestId, plan))).toEqual(first);
  expect(await missionsOf(ev.eventId)).toHaveLength(1);
  const links = await s.su.query("select id from app.messages where conversation_id = $1 and body like $2", [
    chatId,
    `%${first.missionId}%`,
  ]);
  expect(links.rowCount).toBe(1);
});

it("an agent disabled after the turn was delivered answers not_in_turn, recorded, with no mission", async () => {
  const ev = await turn();
  await s.su.query("update app.agents set status = 'disabled' where id = $1", [novaId]);
  try {
    const res = await propose(ev);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: false, code: "not_in_turn" });
  } finally {
    await s.su.query("update app.agents set status = 'ready' where id = $1", [novaId]);
  }
  expect(await missionsOf(ev.eventId)).toEqual([]);
  expect(await claimsOf(ev.eventId)).toEqual([{ decision: "denied", reason: "not_in_turn" }]);
});

it("a chat archived after the turn was delivered answers not_in_turn, recorded, with no mission", async () => {
  const ev = await turn();
  await s.su.query("update app.conversations set archived_at = now() where id = $1", [chatId]);
  try {
    const res = await propose(ev);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: false, code: "not_in_turn" });
  } finally {
    await s.su.query("update app.conversations set archived_at = null where id = $1", [chatId]);
  }
  expect(await missionsOf(ev.eventId)).toEqual([]);
  expect(await claimsOf(ev.eventId)).toEqual([{ decision: "denied", reason: "not_in_turn" }]);
});
