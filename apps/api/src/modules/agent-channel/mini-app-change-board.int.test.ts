import { randomUUID } from "node:crypto";
import { BUILTIN_TOOLS, type MiniAppScope, miniAppToolRefused, sampleVisit } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { inspectionBoard } from "../../testing-mini-app-boards";
import type { SandboxStack } from "../../testing-sandbox";
import { ok, seedMembership, seedUnit } from "../../testing-skills";
import { agentRelease, appTurn, miniAppAgentStack } from "./mini-app-fixtures";

let s: SandboxStack;
let scope: MiniAppScope, board: Awaited<ReturnType<typeof inspectionBoard>>;
beforeAll(async () => {
  s = await miniAppAgentStack();
  const sales = await seedUnit(s.su, { org: s.orgA, name: "Field team", createdBy: s.victorId });
  await seedMembership(s.su, { org: s.orgA, userId: s.samId, unitId: sales });
  board = await inspectionBoard({ sam: s.victor, ana: s.sam, anaId: s.samId, miaId: s.alexId, sales }, false);
  await ok(
    s.victor.request("POST", "/api/v1/channels/" + board.id + "/members", { kind: "agent", id: s.scoutId }),
  );
  board.collection.operations.push("create", "count");
  scope = (await agentRelease(s, { kind: "organization", id: s.orgA }, board.example)).scope;
});
afterAll(async () => s?.stop());
const create = { op: "ocw.db.create", alias: "visits", values: sampleVisit };
const write = async (eventId: string, call: object = create) =>
  (await s.cell("/mini-apps/change", { eventId, scope, call, toolCallId: randomUUID() })).body;
const read = async (
  eventId: string,
  call: object = { op: "ocw.db.query", alias: "visits", query: { count: true } },
) => (await s.cell("/mini-apps/query", { eventId, scope, call })).body;
const denied = miniAppToolRefused("app_unavailable");

async function boardEvent() {
  const card = await ok(
    s.sam.request("POST", board.path, {
      description: "@scout schedule a visit",
      fields: { ...sampleVisit, site: "Bound site", private_note: "THREAD-CANARY" },
      clientMessageId: randomUUID(),
    }),
  );
  const result = await s.su.query(
    `select payload from app.stream_events where stream_id=$1 and type='agent.mention.v1'
    and payload->'message'->>'id'=$2 and payload->'agent'->>'id'=$3`,
    ["cell:" + s.orgA, card.messageId, s.scoutId],
  );
  expect(result.rows).toHaveLength(1);
  const delivered = result.rows[0].payload;
  expect(delivered.turn.tools).toContain(BUILTIN_TOOLS.boardCard);
  return { eventId: String(delivered.eventId), id: card.messageId as string };
}

it("limits a bot to the current turn board and projects only the direct board card", async () => {
  const direct = await appTurn(s);
  expect(await read(direct.eventId)).toEqual(denied);
  expect(await write(direct.eventId)).toEqual(denied);
  const { eventId, id } = await boardEvent();
  const result = await read(eventId);
  expect(result).toMatchObject({
    ok: true,
    page: { count: 1, rows: [{ id, values: { site: "Bound site" }, editable: false }] },
  });
  expect(JSON.stringify(result)).not.toMatch(/THREAD-CANARY|CANARY-ONLY-IN-CHAT|West annex|private_note/);
  expect(
    JSON.stringify(await read(eventId, { op: "ocw.db.get", alias: "visits", id: board.cardId })),
  ).not.toMatch(/West annex|private_note/);
});

it("applies only an authorized board creation with agent attribution and one claim", async () => {
  const { eventId, id } = await boardEvent();
  expect(
    await write(eventId, {
      op: "ocw.db.update",
      alias: "visits",
      id,
      version: 1,
      values: { report: "Text edit" },
      unset: [],
    }),
  ).toEqual(denied);
  expect(await write(eventId, { ...create, values: { ...sampleVisit, site: "@everyone" } })).toEqual(denied);
  const result = await write(eventId);
  expect(result).toMatchObject({ ok: true, receipt: { kind: "saved" } });
  const messageId = result?.receipt.id;
  expect((await ok(s.sam.request("GET", board.path + "/" + messageId))).fields).toMatchObject(sampleVisit);
  const message = await s.su.query("select author_kind,author_id from app.messages where id=$1", [messageId]);
  expect(message.rows).toEqual([{ author_kind: "agent", author_id: s.scoutId }]);
  const ledger = await s.su.query(
    "select tool,status from app.agent_tool_calls where event_id=$1 and decision='allowed'",
    [eventId],
  );
  expect(ledger.rows).toEqual([{ tool: "ocw_app_change", status: "ok" }]);
});

it("requires the underlying board offer, current template and both principals", async () => {
  const { eventId } = await boardEvent();
  await s.su.query("update app.agent_turns set tools=array_remove(tools,$1) where event_id=$2", [
    BUILTIN_TOOLS.boardCard,
    eventId,
  ]);
  expect(await read(eventId)).toEqual(denied);
  expect(await write(eventId)).toEqual(denied);
  const altered = await boardEvent();
  await s.su.query(
    "update app.boards set fields=jsonb_set(fields,'{0,label}',to_jsonb('Renamed'::text)) where conversation_id=$1",
    [board.id],
  );
  expect(await read(altered.eventId)).toEqual(denied);
  expect(await write(altered.eventId)).toEqual(denied);
});
