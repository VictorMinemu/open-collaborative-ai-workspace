import { randomUUID } from "node:crypto";
import {
  AgentChannelMiniAppDraftResponse,
  inspectionExample,
  MINI_APP_TOOL_NAMES,
  MiniAppDraft,
  miniAppToolRefused,
} from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { SandboxStack } from "../../testing-sandbox";
import { ok } from "../../testing-skills";
import { uploadAttachment } from "../../testing-storage";
import { miniAppAgentStack } from "./mini-app-fixtures";

let s: SandboxStack;
beforeAll(async () => {
  s = await miniAppAgentStack();
});
afterAll(async () => s?.stop());
const submit = (eventId: string, extra: object = {}) =>
  s.cell("/mini-apps/draft", { eventId, kind: "draft", ...inspectionExample, ...extra });
const rows = async (eventId: string) =>
  (
    await s.su.query(
      "select author_id,agent_id,version_id,state from app.mini_app_drafts where event_id=$1",
      [eventId],
    )
  ).rows;
const delivered = async () => String((await s.turnOf(s.sam, s.samDm)).eventId);

it("delivers a single private candidate and inert card for the turn's human, charged once to the real tool ledger", async () => {
  const eventId = await delivered();
  const first = await submit(eventId);
  expect(first.status).toBe(200);
  const result = AgentChannelMiniAppDraftResponse.parse(first.body);
  expect(result).toMatchObject({ ok: true, kind: "draft" });
  if (!result.ok || result.kind !== "draft") throw new Error("Expected a draft");
  const { messageId, appId, versionId } = result;
  expect((await submit(eventId)).body).toEqual(miniAppToolRefused("app_limit"));
  expect(await rows(eventId)).toEqual([
    { author_id: s.samId, agent_id: s.scoutId, version_id: versionId, state: "private" },
  ]);
  const draft = MiniAppDraft.parse(await ok(s.sam.request("GET", "/api/v1/mini-apps/drafts/" + versionId)));
  expect(draft).toMatchObject({
    appId,
    versionId,
    authorId: s.samId,
    provenance: "outside_content",
    canRequest: true,
  });
  expect((await s.victor.request("GET", "/api/v1/mini-apps/drafts/" + versionId)).status).toBe(404);
  const card = await ok(s.sam.request("GET", "/api/v1/cards/" + messageId));
  expect(card).toMatchObject({
    kind: "mini_app_draft",
    miniAppDraft: { appId, versionId },
    title: "App draft",
  });
  const ledger = await s.su.query(
    "select decision,status,tool,user_id,agent_id from app.agent_tool_calls where event_id=$1 order by created_at",
    [eventId],
  );
  expect(ledger.rows).toMatchObject([
    { decision: "allowed", status: "ok", tool: "ocw_app_draft", user_id: s.samId, agent_id: s.scoutId },
    { decision: "denied", tool: "ocw_app_draft" },
  ]);
  const audit = await s.su.query("select metadata from app.audit_events where agent_id=$1", [s.scoutId]);
  for (const text of [inspectionExample.source, inspectionExample.manifest.title])
    expect(JSON.stringify([result, audit.rows, card])).not.toContain(text);
});

it("never allows a generic gate, another actor, a missing offer, an unknown event or a stopped turn", async () => {
  const eventId = await delivered();
  for (const tool of MINI_APP_TOOL_NAMES) {
    const generic = await s.cell("/tool-calls", { eventId, tool, agentId: s.scoutId, params: {} });
    expect(generic.body).toMatchObject({ allowed: false, reason: "not_in_turn" });
  }
  expect((await submit(eventId, { agentId: s.scoutId })).body).toEqual(miniAppToolRefused("app_invalid"));
  expect((await submit(eventId, { userId: s.alexId })).body).toEqual(miniAppToolRefused("app_invalid"));
  await s.su.query("update app.agent_turns set tools=array_remove(tools,'ocw_app_draft') where event_id=$1", [
    eventId,
  ]);
  expect((await submit(eventId)).body).toEqual(miniAppToolRefused("app_unavailable"));
  expect((await submit(randomUUID())).body).toEqual(miniAppToolRefused("app_unavailable"));
  expect(await rows(eventId)).toEqual([]);
  const stopped = await delivered();
  await s.su.query("update app.agent_turns set stopped_at=now(),stopped_by_user_id=$2 where event_id=$1", [
    stopped,
    s.samId,
  ]);
  expect((await submit(stopped)).body).toEqual(miniAppToolRefused("app_unavailable"));
  expect(await rows(stopped)).toEqual([]);
});

it("refuses a same-human attachment from a different conversation and accepts a reachable original", async () => {
  const original = { name: "planner.txt", type: "text/plain", bytes: Buffer.from(inspectionExample.source) };
  const attachmentId = await uploadAttachment(s.sam, s.samDm, original);
  const ev = await s.turnOf(s.sam, s.samDm, s.scoutId, { attachmentIds: [attachmentId] });
  const other = await s.newBot("Planner");
  const alternate = await s.turnOf(s.sam, other.dm, other.id);
  const fromAttachment = (eventId: string) =>
    s.cell("/mini-apps/draft", {
      eventId,
      kind: "draft",
      manifest: inspectionExample.manifest,
      attachmentId,
    });
  expect((await fromAttachment(alternate.eventId)).body).toEqual(miniAppToolRefused("app_unavailable"));
  expect((await fromAttachment(ev.eventId)).body).toMatchObject({ ok: true, kind: "draft" });
});

it("honors Stop committed between real storage promotion and the final authoring transaction", async () => {
  const eventId = await delivered();
  const storage = s.stack.built.storage!;
  const previous = storage.put;
  let interrupted = false;
  storage.put = async (...args) => {
    await previous.call(storage, ...args);
    if (args[0].includes("/versions/")) {
      interrupted = true;
      await s.su.query(
        "update app.agent_turns set stopped_at=now(),stopped_by_user_id=$2 where event_id=$1",
        [eventId, s.samId],
      );
    }
  };
  try {
    expect((await submit(eventId)).body).toEqual(miniAppToolRefused("app_unavailable"));
    expect(interrupted).toBe(true);
    expect(await rows(eventId)).toEqual([]);
    const call = await s.su.query("select status from app.agent_tool_calls where event_id=$1", [eventId]);
    expect(call.rows).toEqual([{ status: "blocked" }]);
  } finally {
    storage.put = previous;
  }
});

it("refuses content that cannot compile and any subsequent draft on the same turn", async () => {
  const eventId = await delivered();
  expect((await submit(eventId, { source: "<script>bad()</script>" })).body).toEqual(
    miniAppToolRefused("app_invalid"),
  );
  expect((await submit(eventId)).body).toEqual(miniAppToolRefused("app_limit"));
  expect(await rows(eventId)).toEqual([]);
});
