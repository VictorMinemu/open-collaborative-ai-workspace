import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ApprovalDetail } from "../../../packages/contracts/src/approvals";
import { BUILTIN_TOOLS } from "../../../packages/contracts/src/bot-capabilities";
import { govern } from "../../api/src/testing-quorum";
import {
  CELL_TOKEN,
  callFor,
  type Fixture,
  requiredId,
  seedTurn,
  setRule,
  startToolApprovalFixture,
  stopToolApprovalFixture,
} from "../../api/src/testing-tool-approvals";
import { handoffReview, reviewDecision, submitDecision } from "./decisions";
import type { Access } from "./identity";
import { itemId, loadApprovals } from "./inbox";
import { origin, testPhone } from "./test-phone";

let world: Fixture;
let sam: Access, eve: Access, lead: Access;
beforeAll(async () => {
  world = await startToolApprovalFixture(undefined, { OCW_PUBLIC_API_URL: origin, OCW_TEST_ROUTES: "on" });
  const signedIn = (name: string) =>
    testPhone(world.stack.baseUrl).signIn(
      { email: name + "@example.test", password: "yet-another-long-password" },
      new AbortController().signal,
    );
  sam = await signedIn("sam");
  eve = await signedIn("eve");
  lead = await signedIn("marta");
}, 180000);
afterAll(async () => {
  if (world) await stopToolApprovalFixture(world);
});
async function find(access: Access, id: string) {
  return (await loadApprovals(access)).approvals.find((row) => itemId(row) === id);
}
async function open(access: Access, id: string) {
  const row = await find(access, id);
  if (!row) throw Error("A current synthetic request was expected");
  return reviewDecision(access, row);
}
const propose = async (text: string) => requiredId(await callFor(world, await seedTurn(world), { text }));

it("rechecks a live exact tool call, submits once and retains open-only decisions in the web review", async () => {
  await setRule(world, { mode: "always", approverKind: "requester" });
  const id = await propose(randomUUID());
  const item = await find(sam, id);
  if (!item) throw Error("Missing approval");
  expect(await find(eve, id)).toBeUndefined();
  await expect(reviewDecision(eve, item)).rejects.toMatchObject({ code: "missing" });
  const current = await open(sam, id);
  expect(current.type).toBe("approval");
  expect(await submitDecision(sam, current, { type: "approve", scope: "once" })).toBe("approved");
  await expect(submitDecision(sam, current, { type: "deny" })).rejects.toMatchObject({ code: "changed" });
  expect(await find(sam, id)).toBeUndefined();
  const padded = await propose("  Padded note  ");
  const hidden = await open(sam, padded);
  expect(hidden.type).toBe("handoff");
  expect(await handoffReview(sam, hidden)).toBe("/approvals/" + padded);
  expect(await find(sam, padded)).toBeDefined();
});

it("answers the assigned pending question on its platform card and never queues an offline answer", async () => {
  const turn = await seedTurn(world);
  await world.su.query("update app.agent_turns set tools=tools || $2::text[] where event_id=$1", [
    turn.eventId,
    [BUILTIN_TOOLS.ask],
  ]);
  const response = await fetch(world.stack.baseUrl + "/agent-channel/v1/questions", {
    method: "POST",
    headers: { authorization: "Bearer " + CELL_TOKEN, "content-type": "application/json" },
    body: JSON.stringify({
      eventId: turn.eventId,
      agentId: turn.agentId,
      question: "Choose a note",
      options: ["Notes", "Outline"],
    }),
  });
  expect(response.status).toBe(200);
  const { questionId } = (await response.json()) as { questionId: string };
  expect(await find(eve, questionId)).toBeUndefined();
  const current = await open(sam, questionId);
  const duplicate = await open(sam, questionId);
  expect(await submitDecision(sam, current, { type: "answer", answer: { option: 1 } })).toBe("answered");
  expect(await submitDecision(sam, duplicate, { type: "answer", answer: { option: 0 } })).toBe("already");
  expect(await find(sam, questionId)).toBeUndefined();
});

it("honors the real human quorum, conceals private pointers and invalidates an earlier review on a colleague's vote", async () => {
  await world.su.query("delete from app.tool_approval_policies where organization_id=$1", [world.orgA]);
  await govern(world);
  const text = randomUUID();
  const id = requiredId(await callFor(world, await seedTurn(world), { text }, { floor: "always" }));
  const before = await open(sam, id);
  const hidden = await find(lead, id);
  expect(hidden?.pointer).toBeNull();
  const vote = await open(lead, id);
  for (const value of [world.dm, world.samId, text, world.keeperId])
    expect(JSON.stringify(vote).includes(value)).toBe(false);
  // A private quorum is always open-only on mobile. The colleague uses the
  // owning review and the exact hash provided by that authenticated read.
  expect(before.type).toBe("handoff");
  expect(vote.type).toBe("handoff");
  expect(await handoffReview(lead, vote)).toBe("/approvals/" + id);
  if (hidden?.type !== "approval") throw Error("Missing live request");
  const detail = ApprovalDetail.parse(await lead.request("GET", "/approvals/" + id));
  expect(detail.actionHash).toBe(hidden.approval.actionHash);
  expect(detail.viewerCan).toContain("decide");
  const result = await lead.request("POST", "/approvals/" + id + "/decision", {
    outcome: "approved",
    actionHash: detail.actionHash,
  });
  expect(result).toMatchObject({ quorum: { completed: 1 } });
  expect(await find(lead, id)).toBeUndefined();
  await expect(handoffReview(sam, before)).rejects.toMatchObject({ code: "changed" });
  expect(await find(eve, id)).toBeUndefined();
});
