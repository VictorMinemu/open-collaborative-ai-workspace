import { randomUUID } from "node:crypto";
import { AgentCard, ApprovalList, type ApprovalSummary, BUILTIN_TOOLS, InboxList } from "@ocw/contracts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TestClient } from "../../testing";
import type { FakeDevice } from "../../testing-device";
import {
  approvalRow,
  CELL_TOKEN,
  callFor,
  clearRequests,
  decideAs,
  type Fixture,
  type Json,
  ok,
  requiredId,
  seedTurn,
  setRule,
  startToolApprovalFixture,
  stopToolApprovalFixture,
} from "../../testing-tool-approvals";
import { CLAUDE_CATALOG, CODEX_CATALOG, connectWithProject, pairDevice } from "../../testing-workzone";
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
/** A public channel with Sam, Marta and Keeper: a request raised there shows a summary card (07.5 P-07). */
let ops: string;
/** Luis's paired device (he is a developer here), its project and his DM with Keeper: a Work Zone proposal for him. */
let device: FakeDevice | undefined;
let deviceId: string;
let projectId: string;
let luisDm: string;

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
async function toolCall(
  turn: Parameters<typeof seedTurn>[1] = {},
  args: Record<string, unknown> = { text: `note ${randomUUID().slice(0, 6)}` },
): Promise<string> {
  return requiredId(await callFor(f, await seedTurn(f, turn), args));
}

/** The fake cell's call to the Agent Channel API, as the plugin makes it. */
async function cell(path: string, body: unknown): Promise<Json> {
  const res = await fetch(`${f.stack.baseUrl}/agent-channel/v1${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${CELL_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as Json;
  if (res.status !== 200) throw new Error(`${path}: ${res.status} ${JSON.stringify(json)}`);
  return json;
}

/** A turn of Keeper that was offered `tool` (seeded turns are offered the Notes tool only). */
async function turnWith(tool: string, turn: Parameters<typeof seedTurn>[1] = {}) {
  const t = await seedTurn(f, turn);
  await f.su.query("update app.agent_turns set tools = tools || $2::text[] where event_id = $1", [
    t.eventId,
    [tool],
  ]);
  return t;
}

/** Keeper proposes a weekly automation for Sam from his DM (`ocw_automation_propose`): Sam decides it. */
async function automationProposal(): Promise<string> {
  const t = await turnWith(BUILTIN_TOOLS.automationPropose);
  const r = await cell("/automations/propose", {
    eventId: t.eventId,
    agentId: f.keeperId,
    name: `Weekly notes ${randomUUID().slice(0, 4)}`,
    instructions: "Every Friday, list this week's notes.",
    schedule: { cron: "0 17 * * 5", timeZone: "Europe/Madrid" },
    target: { kind: "here" },
  });
  return r.approvalId as string;
}

/** Keeper proposes a Work Zone session on Luis's device from Luis's DM (`ocw_start_work_zone`): Luis starts it. */
async function workZoneProposal(): Promise<string> {
  const t = await turnWith(BUILTIN_TOOLS.startWorkZone, {
    conversationId: luisDm,
    userId: f.luisId,
    userClient: f.luis,
  });
  const r = await cell("/work-zone/proposals", {
    eventId: t.eventId,
    agentId: f.keeperId,
    projectId,
    deviceId,
    prompt: "Fix the ledger rounding",
  });
  if (!r.approvalId) throw new Error(`work zone proposal refused: ${JSON.stringify(r)}`);
  return r.approvalId as string;
}

/** The display of a request's card as its reader sees it (07.5 P-07: `exact`, `summary` or `review_only`). */
async function displayOf(as: TestClient, approvalId: string): Promise<string | undefined> {
  const card = AgentCard.parse(
    await ok(as.request("GET", `/api/v1/cards/${(await approvalRow(f, approvalId)).card_message_id}`)),
  );
  return card.approval?.display;
}

const decisionOf = (list: InboxList, id: string) => approvalOf(list, id).decision;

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
  ops = (await ok(f.victor.request("POST", "/api/v1/channels", { name: "ops" }))).id as string;
  for (const member of [
    { kind: "user", id: f.samId },
    { kind: "user", id: f.martaId },
    { kind: "agent", id: f.keeperId },
  ]) {
    await ok(f.victor.request("POST", `/api/v1/channels/${ops}/members`, member));
  }
  // Pairing a device is developer+ (ADR-0058): Luis is a developer in this file.
  await f.su.query("update app.org_members set role = 'developer' where user_id = $1", [f.luisId]);
  const paired = await pairDevice(f.stack, f.luis, "Luis's laptop");
  deviceId = paired.deviceId;
  ({ device, projectId } = await connectWithProject(f.stack, f.luis, paired.token, {
    localId: "lp_ledger",
    name: "ledger-api",
  }));
  device.capabilities([CLAUDE_CATALOG, CODEX_CATALOG], false);
  for (let i = 0; i < 100; i++) {
    const r = await f.su.query("select runtime_catalog from app.devices where id = $1", [deviceId]);
    if ((r.rows[0].runtime_catalog as unknown[]).length === 2) break;
    await new Promise((res) => setTimeout(res, 50));
  }
  luisDm = (
    await ok(f.luis.request("POST", "/api/v1/dms", { participants: [{ kind: "agent", id: f.keeperId }] }))
  ).id as string;
}, 240_000);

afterAll(async () => {
  await device?.close().catch(() => {});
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

// ---------------------------------------------------------------------------------------------------- Task 2

describe("order, cap and decision mode (Task 2, D-02, D-03, UI-SPEC § 3.1, § 3.3, § 3.5)", () => {
  it("lists expiring soonest first", async () => {
    const [inTwoHours, inTenMinutes, inThreeDays] = [
      await testRequest("test.inbox", f.samId),
      await testRequest("test.inbox", f.samId),
      await testRequest("test.inbox", f.samId),
    ];
    for (const [id, interval] of [
      [inTwoHours, "2 hours"],
      [inTenMinutes, "10 minutes"],
      [inThreeDays, "3 days"],
    ] as const) {
      await f.su.query("update app.approval_requests set expires_at = now() + $2::interval where id = $1", [
        id,
        interval,
      ]);
    }
    expect(ids(await inbox(f.sam))).toEqual([inTenMinutes, inTwoHours, inThreeDays]);
  });

  it("returns at most 100 items while total is the real count (101), the latest expiry left out", async () => {
    const created = await f.stack.built.core.db.withTenant(
      { organizationId: f.orgA, userId: f.samId },
      async (tx) => {
        const out: string[] = [];
        for (let i = 0; i < 101; i++) {
          out.push(
            (
              await f.stack.built.approvals.request(tx, {
                kind: "test.inbox",
                resourceId: randomUUID(),
                requestedByAgentId: null,
                requestedForUserId: f.samId,
                eventId: null,
              })
            ).id,
          );
        }
        return out;
      },
    );
    const last = created[17] as string;
    await f.su.query(
      "update app.approval_requests set expires_at = now() + interval '5 hours' where id = $1",
      [last],
    );
    const sam = await inbox(f.sam);
    expect(sam.items).toHaveLength(100);
    expect(sam.total).toBe(101);
    expect(ids(sam)).not.toContain(last);
    expect(new Set(ids(sam))).toEqual(new Set(created.filter((id) => id !== last)));
    // The badge's count is the same rule without composing anything.
    const count = await f.stack.built.core.db.withTenant({ organizationId: f.orgA, userId: f.samId }, (tx) =>
      f.stack.built.approvals.pendingCountForViewer(tx, f.samId),
    );
    expect(count).toBe(101);
    expect((await inbox(f.dana)).total).toBe(0);
  });

  it("decides inline what the in-chat card decides in place, and only opens the rest", async () => {
    await setRule(f, { mode: "always", approverKind: "requester" });
    const memory = await memoryProposal();
    const exact = await toolCall();
    // A value with surrounding spaces is not shown as is: the card shows `review_only` and approves only on the review.
    const reviewOnly = await toolCall({}, { text: "  padded note  " });
    // Raised in #ops: the card shows a summary (no values), so it has no in-card decision.
    const summary = await toolCall({ conversationId: ops, conversationKind: "channel" });
    const automation = await automationProposal();
    const hrStyle = await testRequest("hr.inbox_probe", f.samId);
    const other = await testRequest("test.inbox", f.samId);
    const workZone = await workZoneProposal();

    expect(await displayOf(f.sam, exact)).toBe("exact");
    expect(await displayOf(f.sam, reviewOnly)).toBe("review_only");
    expect(await displayOf(f.sam, summary)).toBe("summary");

    const sam = await inbox(f.sam);
    expect(sam.total).toBe(7);
    expect(decisionOf(sam, memory)).toBe("inline");
    expect(decisionOf(sam, exact)).toBe("inline");
    expect(decisionOf(sam, automation)).toBe("inline");
    expect(decisionOf(sam, reviewOnly)).toBe("open");
    expect(decisionOf(sam, summary)).toBe("open");
    expect(decisionOf(sam, hrStyle)).toBe("open");
    expect(decisionOf(sam, other)).toBe("open");

    const luis = await inbox(f.luis);
    expect(ids(luis)).toEqual([workZone]);
    expect(decisionOf(luis, workZone)).toBe("inline");
  });

  it("has no pointer until plan 16: every item is pointer-less and drops where it was raised (D-36)", async () => {
    await setRule(f, { mode: "always", approverKind: "requester" });
    await toolCall({ conversationId: ops, conversationKind: "channel" });
    await toolCall();
    const sam = await inbox(f.sam);
    expect(sam.items).toHaveLength(2);
    expect(sam.byConversation).toEqual({});
    for (const item of sam.items) {
      expect(item.pointer).toBeNull();
      if (item.type !== "approval") throw new Error("approval items only in this plan");
      expect(item.approval.headline?.origin).toBeUndefined();
      expect(item.approval.headline?.context).toBeNull();
    }
    expect(JSON.stringify(sam)).not.toContain(ops);
    expect(JSON.stringify(sam)).not.toContain("# ops");
  });
});
