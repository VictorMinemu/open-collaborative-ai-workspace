import { randomUUID } from "node:crypto";
import { ApprovalDetail, BUILTIN_TOOLS, InboxList } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { mobileUser } from "../../testing-native-notices";
import { govern } from "../../testing-quorum";
import {
  CELL_TOKEN,
  callFor,
  type Fixture,
  ok,
  requiredId,
  seedTurn,
  setRule,
  startToolApprovalFixture,
  stopToolApprovalFixture,
} from "../../testing-tool-approvals";

let f: Fixture;
let phone: TestClient, other: TestClient, lead: TestClient;
const inbox = async (client: TestClient) =>
  InboxList.parse(await ok(client.request("GET", "/api/v1/approvals-inbox")));
const row = async (client: TestClient, id: string) => {
  const current = (await inbox(client)).items.find((r) => r.type === "approval" && r.approval.id === id);
  return current?.type === "approval" ? current : null;
};
const decision = (client: TestClient, id: string, actionHash: string, outcome: "approved" | "denied") =>
  client.request("POST", "/api/v1/approvals/" + id + "/decision", { outcome, actionHash });
const read = async (client: TestClient, id: string) =>
  ApprovalDetail.parse(await ok(client.request("GET", "/api/v1/approvals/" + id)));
const request = async (text: string) => requiredId(await callFor(f, await seedTurn(f), { text }));
beforeAll(async () => {
  f = await startToolApprovalFixture();
  const mobile = (user: string) => mobileUser(f.stack.baseUrl, user, "yet-another-long-password");
  phone = await mobile("sam");
  other = await mobile("eve");
  lead = await mobile("marta");
}, 180000);
afterAll(async () => {
  if (f) await stopToolApprovalFixture(f);
});

it("honors the owning inline or open decision, revalidates the action hash and accepts a decision once", async () => {
  await setRule(f, { mode: "always", approverKind: "requester" });
  const id = await request(randomUUID());
  const opened = await request("  Padded note  ");
  expect((await row(phone, opened))?.decision).toBe("open");
  const eligible = await row(phone, id);
  expect(eligible?.decision).toBe("inline");
  const { actionHash } = await read(phone, id);
  expect(eligible?.approval.actionHash).toBe(actionHash);
  expect(await row(other, id)).toBeNull();
  expect((await other.request("GET", "/api/v1/approvals/" + id)).status).toBe(404);
  expect((await decision(other, id, actionHash, "approved")).status).toBe(404);
  expect((await decision(phone, id, "a".repeat(64), "approved")).status).toBe(409);
  expect((await row(phone, id))?.approval.actionHash).toBe(actionHash);
  const accepted = await decision(phone, id, actionHash, "approved");
  expect(accepted.status).toBe(200);
  expect(await row(phone, id)).toBeNull();
  expect((await decision(phone, id, actionHash, "denied")).status).toBe(409);
  const separate = await read(phone, opened);
  expect((await decision(f.sam, opened, separate.actionHash, "denied")).status).toBe(200);
  expect(await row(phone, opened)).toBeNull();
  expect((await decision(phone, opened, separate.actionHash, "approved")).status).toBe(409);
});

it("answers a live question through its actual card once and discloses no item to another tenant", async () => {
  const t = await seedTurn(f);
  await f.su.query("update app.agent_turns set tools=tools || $2::text[] where event_id=$1", [
    t.eventId,
    [BUILTIN_TOOLS.ask],
  ]);
  const result = await fetch(f.stack.baseUrl + "/agent-channel/v1/questions", {
    method: "POST",
    headers: { authorization: "Bearer " + CELL_TOKEN, "content-type": "application/json" },
    body: JSON.stringify({
      eventId: t.eventId,
      agentId: t.agentId,
      question: "What should be reviewed?",
      options: ["Notes", "Outline"],
    }),
  });
  expect(result.status).toBe(200);
  const { questionId, cardMessageId } = (await result.json()) as {
    questionId: string;
    cardMessageId: string;
  };
  const item = async (client: TestClient) =>
    (await inbox(client)).items.find((i) => i.type === "question" && i.question.id === questionId);
  expect((await item(phone))?.pointer?.cardMessageId).toBe(cardMessageId);
  expect(await item(other)).toBeUndefined();
  const answer = (client: TestClient) =>
    client.request("POST", "/api/v1/cards/" + cardMessageId + "/answer", { option: 1 });
  expect((await answer(other)).status).toBe(404);
  expect((await answer(phone)).status).toBe(200);
  expect(await item(phone)).toBeUndefined();
  expect((await answer(phone)).status).toBe(409);
});

it("counts one human vote, respects hidden context and immediately reflects a colleague's denial", async () => {
  await f.su.query("delete from app.tool_approval_policies where organization_id=$1", [f.orgA]);
  await govern(f);
  const privateText = randomUUID();
  const id = requiredId(await callFor(f, await seedTurn(f), { text: privateText }, { floor: "always" }));
  const before = await row(phone, id);
  const hidden = await row(lead, id);
  expect(before?.approval.quorum?.requesterConfirmation).toBeDefined();
  expect(hidden?.pointer).toBeNull();
  for (const value of [f.dm, f.samId, privateText, f.keeperId])
    expect(JSON.stringify(hidden).includes(value)).toBe(false);
  const vote = await read(lead, id);
  expect((await decision(lead, id, vote.actionHash, "approved")).status).toBe(200);
  expect(await row(lead, id)).toBeNull();
  expect((await row(phone, id))?.approval.quorum?.completed).toBe(1);
  const remaining = await read(f.luis, id);
  expect((await decision(f.luis, id, remaining.actionHash, "denied")).status).toBe(200);
  expect(await row(phone, id)).toBeNull();
  expect(await row(other, id)).toBeNull();
});
