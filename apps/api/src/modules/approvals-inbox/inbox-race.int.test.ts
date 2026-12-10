import { randomUUID } from "node:crypto";
import { InboxList } from "@ocw/contracts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import {
  approvalRow,
  callFor,
  clearRequests,
  type Fixture,
  type Json,
  ok,
  requiredId,
  seedTurn,
  setRule,
  startToolApprovalFixture,
  stopToolApprovalFixture,
} from "../../testing-tool-approvals";

/**
 * 07.24-16 Task 2 (AGS2-01; D-03; T-0724-16-T, T-0724-16-E): deciding from the Approvals inbox adds no decision path. The
 * inbox decides through the routes the in-chat card and the review already use (`POST /cards/:messageId/decision`,
 * `POST /approvals/:id/decision`), so a decision taken from the inbox and one taken in the chat race exactly as two
 * in-chat decisions do: one wins, the other gets 409 `approval_already_decided`; an expired request is 409
 * `approval_expired` on both routes; afterwards the item is in nobody's inbox. Concurrent decisions are separate HTTP
 * requests fired together, each in its own transaction. Real PostgreSQL + Redis.
 *
 * Cast (`testing-tool-approvals.ts`): Sam decides from his inbox; Dana plays the second decider who decides in the chat
 * (`#ops-race`, a public channel both read); Keeper is the organization bot that asks.
 */

let f: Fixture;
let ops: string;

type Res = { status: number; body: Json | null };

const inbox = async (as: TestClient) =>
  InboxList.parse(await ok(as.request("GET", "/api/v1/approvals-inbox")));
const listed = async (as: TestClient) =>
  (await inbox(as)).items.map((i) => (i.type === "approval" ? i.approval.id : i.question.id));
const codeOf = (r: Res) => (r.body?.error as Json | undefined)?.code;

/** The request's card and the hash its readers are shown (the inbox item's `approval.actionHash`). */
async function shown(as: TestClient, id: string): Promise<{ card: string; actionHash: string }> {
  const item = (await inbox(as)).items.find((i) => i.type === "approval" && i.approval.id === id);
  if (item?.type !== "approval") throw new Error(`${id} is not in the inbox`);
  const row = await approvalRow(f, id);
  expect(item.approval.actionHash).toBe(row.action_hash);
  return { card: row.card_message_id as string, actionHash: item.approval.actionHash };
}

const decideOnCard = (as: TestClient, card: string, outcome: "approved" | "denied", actionHash: string) =>
  as.request("POST", `/api/v1/cards/${card}/decision`, { outcome, actionHash }) as Promise<Res>;
const decideOnRequest = (as: TestClient, id: string, outcome: "approved" | "denied", actionHash: string) =>
  as.request("POST", `/api/v1/approvals/${id}/decision`, { outcome, actionHash }) as Promise<Res>;

/** Exactly one 200 and one 409 `approval_already_decided`, in either order. */
function oneWins(results: Res[]): void {
  expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  const loser = results.find((r) => r.status === 409) as Res;
  expect(codeOf(loser)).toBe("approval_already_decided");
}

/** A pending `tool.call` request from a fresh turn of Keeper for Sam (his DM unless `turn` says where). */
async function toolCall(turn: Parameters<typeof seedTurn>[1] = {}): Promise<string> {
  return requiredId(await callFor(f, await seedTurn(f, turn), { text: `note ${randomUUID().slice(0, 6)}` }));
}

/** Keeper proposes a note into Sam's private memory with Keeper, from a turn in Sam's DM: only Sam decides it. */
async function memoryProposal(): Promise<string> {
  const t = await seedTurn(f);
  const input = {
    origin: { kind: "agent_turn" as const, eventId: t.eventId, agentId: f.keeperId },
    scope: "personal" as const,
    path: `notes/race-${randomUUID().slice(0, 8)}.md`,
    op: "create" as const,
    content: "Prefers calls in the morning.\n",
  };
  const prescan = await f.stack.built.memory.prescan(f.orgA, input);
  const r = await f.stack.built.core.db.withTenant({ organizationId: f.orgA, userId: null }, (tx) =>
    f.stack.built.memory.propose(tx, input, prescan),
  );
  if ("refused" in r) throw new Error(`memory proposal refused: ${r.refused}`);
  return r.approvalId;
}

beforeAll(async () => {
  f = await startToolApprovalFixture();
  ops = (await ok(f.victor.request("POST", "/api/v1/channels", { name: "ops-race" }))).id as string;
  for (const member of [
    { kind: "user", id: f.samId },
    { kind: "user", id: f.danaId },
    { kind: "agent", id: f.keeperId },
  ]) {
    await ok(f.victor.request("POST", `/api/v1/channels/${ops}/members`, member));
  }
}, 240_000);

afterAll(async () => {
  await stopToolApprovalFixture(f);
});

beforeEach(async () => {
  await clearRequests(f);
  await f.su.query("delete from app.approval_requests where organization_id = $1", [f.orgA]);
  await f.su.query("delete from app.memory_proposals where organization_id = $1", [f.orgA]);
  await f.su.query("delete from app.agent_usage_daily");
});

describe("deciding from the inbox races exactly like deciding in the chat (D-03)", () => {
  it("Sam decides from the inbox through POST /cards/:messageId/decision while Dana decides the card in the chat: one wins, the other gets 409 approval_already_decided; the item leaves the inbox for both", async () => {
    // Both are named approvers, so both have the request in their inbox.
    await setRule(f, { mode: "always", approverKind: "users", approverUserIds: [f.samId, f.danaId] });
    for (let round = 0; round < 3; round++) {
      const id = await toolCall({ conversationId: ops, conversationKind: "channel" });
      const { card, actionHash } = await shown(f.sam, id);
      expect(await listed(f.dana)).toContain(id);
      // A summary card in a shared channel is denied in place (approving needs the review): the inbox's in-place
      // decision and Dana's in the chat are the same card route.
      const results = await Promise.all([
        decideOnCard(f.sam, card, "denied", actionHash),
        decideOnCard(f.dana, card, "denied", actionHash),
      ]);
      oneWins(results);
      expect(await listed(f.sam)).not.toContain(id);
      expect(await listed(f.dana)).not.toContain(id);
      expect((await approvalRow(f, id)).status).toBe("denied");
    }
  });

  it("the inbox's review (POST /approvals/:id/decision) against the chat card: one wins, the other gets 409 approval_already_decided", async () => {
    await setRule(f, { mode: "always", approverKind: "users", approverUserIds: [f.samId, f.danaId] });
    const id = await toolCall({ conversationId: ops, conversationKind: "channel" });
    const { card, actionHash } = await shown(f.sam, id);
    oneWins(
      await Promise.all([
        decideOnRequest(f.sam, id, "approved", actionHash),
        decideOnCard(f.dana, card, "denied", actionHash),
      ]),
    );
    expect(await listed(f.sam)).not.toContain(id);
    expect(await listed(f.dana)).not.toContain(id);
  });

  it("an exact card in Sam's DM decided inline from the inbox and on the card at once: one wins", async () => {
    await setRule(f, { mode: "always", approverKind: "requester" });
    const id = await toolCall();
    const { card, actionHash } = await shown(f.sam, id);
    const item = (await inbox(f.sam)).items.find((i) => i.type === "approval" && i.approval.id === id);
    expect(item?.type === "approval" && item.decision).toBe("inline");
    oneWins(
      await Promise.all([
        decideOnCard(f.sam, card, "approved", actionHash),
        decideOnRequest(f.sam, id, "denied", actionHash),
      ]),
    );
    expect(await listed(f.sam)).not.toContain(id);
  });

  it("an expired one gives 409 approval_expired from both routes and is absent from the inbox", async () => {
    await setRule(f, { mode: "always", approverKind: "users", approverUserIds: [f.samId, f.danaId] });
    const id = await toolCall({ conversationId: ops, conversationKind: "channel" });
    const { card, actionHash } = await shown(f.sam, id);
    await f.su.query(
      "update app.approval_requests set expires_at = now() - interval '1 second' where id = $1",
      [id],
    );
    expect(await listed(f.sam)).not.toContain(id);
    expect(await listed(f.dana)).not.toContain(id);
    const viaRequest = await decideOnRequest(f.sam, id, "approved", actionHash);
    expect(viaRequest.status).toBe(409);
    expect(codeOf(viaRequest)).toBe("approval_expired");
    const viaCard = await decideOnCard(f.dana, card, "denied", actionHash);
    expect(viaCard.status).toBe(409);
    expect(codeOf(viaCard)).toBe("approval_expired");
    expect((await approvalRow(f, id)).status).toBe("pending");
  });

  it("a memory.write proposal decided twice at once through POST /approvals/:id/decision: one wins", async () => {
    const id = await memoryProposal();
    const { actionHash } = await shown(f.sam, id);
    oneWins(
      await Promise.all([
        decideOnRequest(f.sam, id, "approved", actionHash),
        decideOnRequest(f.sam, id, "approved", actionHash),
      ]),
    );
    expect(await listed(f.sam)).not.toContain(id);
    expect((await approvalRow(f, id)).status).not.toBe("pending");
  });
});
