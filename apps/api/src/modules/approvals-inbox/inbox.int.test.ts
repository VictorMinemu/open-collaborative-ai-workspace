import { randomUUID } from "node:crypto";
import { ApprovalList, type ApprovalSummary, InboxList } from "@ocw/contracts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TestClient } from "../../testing";
import {
  approvalRow,
  callFor,
  clearRequests,
  decideAs,
  type Fixture,
  ok,
  requiredId,
  seedTurn,
  setRule,
  startToolApprovalFixture,
  stopToolApprovalFixture,
} from "../../testing-tool-approvals";
import type { ApprovalKind } from "../approval";

/**
 * 07.24-09 (AGS2-01; D-01, D-02, D-03, D-28, D-36): `GET /api/v1/approvals-inbox`, every pending request the viewer
 * may decide, read-only, decided by each kind's own `canDecide` in the approval module. Real PostgreSQL + Redis, the
 * real routes. Cast and seeding: `testing-tool-approvals.ts` (Víctor admin; Sam, Dana standard; Marta lead; Keeper the
 * organization bot in Sam's DM; Eve the admin of organization B). Dana plays the other member of the same organization.
 *
 * Test-only kinds stand in where a real kind needs no more than its decider rule: `test.inbox` (decided by the person it
 * was requested for), `test.anyone` (decided by anyone who can read the row: the cross-tenant probe) and
 * `hr.inbox_probe` (an HR-style kind its requester decides, for the decision mode).
 */

let f: Fixture;
/** A private channel Sam and Keeper are in and Marta is not (D-36). */
let legal: string;

const inbox = async (as: TestClient) =>
  InboxList.parse(await ok(as.request("GET", "/api/v1/approvals-inbox")));
const pendingAsDecider = async (as: TestClient) =>
  ApprovalList.parse(await ok(as.request("GET", "/api/v1/approvals?role=decider&status=pending")));
const ids = (list: InboxList) =>
  list.items.map((i) => (i.type === "approval" ? i.approval.id : i.question.id));
const approvalOf = (list: InboxList, id: string) => {
  const item = list.items.find((i) => i.type === "approval" && i.approval.id === id);
  if (item?.type !== "approval") throw new Error(`no approval item ${id}`);
  return item;
};

function testKind(kind: string, canDecide: ApprovalKind["canDecide"]): ApprovalKind {
  return {
    kind,
    mode: "server_apply",
    resourceType: "test_action",
    ttlMs: 60 * 60 * 1000,
    async hashInput(_tx, row) {
      return [row.resourceId];
    },
    canDecide,
    async audience(_tx, row) {
      return row.requestedForUserId ? [row.requestedForUserId] : [];
    },
    async view() {
      return { type: "fields", title: "Test action", fields: [] };
    },
    async apply() {
      return { ok: true };
    },
  };
}

/** A pending request of a test kind made for `userId` in `organizationId` (organization A by default). */
async function testRequest(kind: string, userId: string, organizationId = f.orgA): Promise<string> {
  const out = await f.stack.built.core.db.withTenant({ organizationId, userId }, (tx) =>
    f.stack.built.approvals.request(tx, {
      kind,
      resourceId: randomUUID(),
      requestedByAgentId: null,
      requestedForUserId: userId,
      eventId: null,
    }),
  );
  return out.id;
}

/** Keeper proposes a note into Sam's private memory with Keeper, from a turn in Sam's DM: only Sam decides it. */
async function memoryProposal(): Promise<string> {
  const t = await seedTurn(f);
  const input = {
    origin: { kind: "agent_turn" as const, eventId: t.eventId, agentId: f.keeperId },
    scope: "personal" as const,
    path: `notes/inbox-${randomUUID().slice(0, 8)}.md`,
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

/** A pending `tool.call` request from a fresh turn of Keeper for Sam (his DM unless `turn` says where). */
async function toolCall(turn: Parameters<typeof seedTurn>[1] = {}): Promise<string> {
  return requiredId(await callFor(f, await seedTurn(f, turn), { text: `note ${randomUUID().slice(0, 6)}` }));
}

/** What `/approvals` lists, minus the where-raised fields the inbox drops for a pointer-less item (D-36). */
function withoutOrigin(s: ApprovalSummary): ApprovalSummary {
  if (!s.headline) return s;
  const { origin: _origin, ...headline } = s.headline;
  return { ...s, headline: s.kind === "tool.call" ? { ...headline, context: null } : headline };
}

beforeAll(async () => {
  f = await startToolApprovalFixture();
  f.stack.built.approvals.register(
    testKind("test.inbox", async (_tx, userId, row) => userId === row.requestedForUserId),
  );
  f.stack.built.approvals.register(testKind("test.anyone", async () => true));
  f.stack.built.approvals.register(
    testKind("hr.inbox_probe", async (_tx, userId, row) => userId === row.requestedForUserId),
  );
  legal = (
    await ok(f.victor.request("POST", "/api/v1/channels", { name: "legal-private", visibility: "private" }))
  ).id as string;
  for (const member of [
    { kind: "user", id: f.samId },
    { kind: "agent", id: f.keeperId },
  ]) {
    await ok(f.victor.request("POST", `/api/v1/channels/${legal}/members`, member));
  }
}, 240_000);

afterAll(async () => {
  await stopToolApprovalFixture(f);
});

beforeEach(async () => {
  await clearRequests(f);
  await f.su.query("delete from app.approval_requests where organization_id = any($1)", [[f.orgA, f.orgB]]);
  await f.su.query("delete from app.memory_proposals where organization_id = $1", [f.orgA]);
  await f.su.query("delete from app.agent_usage_daily");
});

// ---------------------------------------------------------------------------------------------------- Task 1

describe("tracer: Sam sees exactly the requests he decides (Task 1, D-01, D-02)", () => {
  it("a memory.write proposal and a tool.call request for Sam are in his inbox; Dana, an admin who does not decide them and another tenant see neither; an HR request Sam cannot decide is absent", async () => {
    await setRule(f, { mode: "always", approverKind: "requester" });
    const memory = await memoryProposal();
    const tool = await toolCall();
    // A real HR kind Sam has no grain for (`hr.change`: HR managers decide), straight in the table.
    const hr = randomUUID();
    await f.su.query(
      `insert into app.approval_requests
         (id, organization_id, kind, mode, resource_type, resource_id, action_hash, expires_at)
       values ($1, $2, 'hr.change', 'server_apply', 'hr_proposal', $3, $4, now() + interval '1 hour')`,
      [hr, f.orgA, randomUUID(), "a".repeat(64)],
    );

    const sam = await inbox(f.sam);
    expect(ids(sam).sort()).toEqual([memory, tool].sort());
    expect(sam.total).toBe(2);
    expect(sam.byConversation).toEqual({});
    // Each item is the summary `/approvals` lists for that id (minus where it was raised: no pointer yet, D-36).
    const listed = await pendingAsDecider(f.sam);
    for (const id of [memory, tool]) {
      const item = approvalOf(sam, id);
      expect(item).toMatchObject({ type: "approval", pointer: null });
      const summary = listed.items.find((s) => s.id === id);
      expect(summary, id).toBeDefined();
      expect(item.approval).toEqual(withoutOrigin(summary as ApprovalSummary));
      expect(item.approval.viewerCan).toEqual(["decide"]);
    }
    expect(ids(sam)).not.toContain(hr);

    for (const other of [f.dana, f.eve]) {
      expect(await inbox(other)).toEqual({ items: [], total: 0, byConversation: {} });
    }
    // The admin decides neither (the requester rule, Sam's private memory); whatever else he may decide is his.
    const admin = await inbox(f.victor);
    expect(ids(admin)).not.toContain(memory);
    expect(ids(admin)).not.toContain(tool);
  });

  it("a decided request and an expired one leave the inbox", async () => {
    await setRule(f, { mode: "always", approverKind: "requester" });
    const decided = await toolCall();
    const expired = await toolCall();
    const waiting = await toolCall();
    expect((await decideAs(f, f.sam, decided, "denied")).status).toBe(200);
    await f.su.query(
      "update app.approval_requests set expires_at = now() - interval '1 second' where id = $1",
      [expired],
    );
    const sam = await inbox(f.sam);
    expect(ids(sam)).toEqual([waiting]);
    expect(sam.total).toBe(1);
  });

  it("answers 401 without a session", async () => {
    const anon = new TestClient(f.stack.baseUrl);
    expect((await anon.request("GET", "/api/v1/approvals-inbox")).status).toBe(401);
  });

  it("is read-only: the only route under /approvals-inbox is GET, and /approvals keeps its routes (D-03, D-28)", () => {
    const routes = [...f.stack.built.authz.routes.keys()];
    expect(routes.filter((r) => r.includes("/approvals-inbox"))).toEqual(["GET /api/v1/approvals-inbox"]);
    expect(f.stack.built.authz.routes.get("GET /api/v1/approvals-inbox")).toBe("user");
    expect(routes.filter((r) => / \/api\/v1\/approvals(\/|$)/.test(r)).sort()).toEqual([
      "GET /api/v1/approvals",
      "GET /api/v1/approvals/:id",
      "POST /api/v1/approvals/:id/decision",
    ]);
  });

  it("another organization's requests never appear, even of a kind anyone may decide", async () => {
    const mine = await testRequest("test.anyone", f.samId);
    const theirs = await testRequest("test.anyone", f.eveId, f.orgB);
    expect(ids(await inbox(f.sam))).toEqual([mine]);
    expect(ids(await inbox(f.eve))).toEqual([theirs]);
    expect((await inbox(f.eve)).total).toBe(1);
  });

  it("an item in a conversation the decider cannot read is listed with no pointer and nothing that names it (D-36)", async () => {
    await setRule(f, { mode: "always", approverKind: "users", approverUserIds: [f.martaId] });
    const id = await toolCall({ conversationId: legal, conversationKind: "channel" });
    // Marta is not in #legal-private: she cannot read the card.
    expect(
      (await f.marta.request("GET", `/api/v1/cards/${(await approvalRow(f, id)).card_message_id}`)).status,
    ).toBe(404);

    const marta = await inbox(f.marta);
    expect(ids(marta)).toEqual([id]);
    const item = approvalOf(marta, id);
    expect(item.pointer).toBeNull();
    expect(item.approval.headline?.origin).toBeUndefined();
    expect(item.approval.headline?.context).toBeNull();
    expect(marta.byConversation).toEqual({});
    const serialized = JSON.stringify(marta);
    expect(serialized).not.toContain("legal-private");
    expect(serialized).not.toContain(legal);

    // `/approvals` lists it for Marta exactly as before (D-28): the 07.5 line still says where it was asked.
    const listed = (await pendingAsDecider(f.marta)).items.find((s) => s.id === id);
    expect(listed?.headline?.origin).toEqual({ kind: "channel", name: "legal-private" });
    expect(listed?.headline?.context).toBe("# legal-private");
  });
});
