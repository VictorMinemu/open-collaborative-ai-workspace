import { randomUUID } from "node:crypto";
import { NoticeList, type WorkLaunchActionRef, WorkLaunchOpen, WorkLaunchRefresh } from "@ocw/contracts";
import { expect, it } from "vitest";
import { keysFixture } from "../../testing-keys";
import { ok } from "../../testing-tool-approvals";
import { launchCardFixture } from "../../testing-work-launch";
import { deviceBarrier } from "../../testing-work-session-core";
import { settled } from "../../testing-workzone";

const base = "/api/v1/work-sessions";
const fixture = keysFixture();
const { launch, run, world } = launchCardFixture(fixture);
type Launch = Awaited<ReturnType<typeof launch>>;
const originPath = (item: Launch) => `${base}/origins/${item.messageId}`;
const followPath = (item: Launch) => `${base}/${item.id}/follow`;
async function refresh(item: Launch, person = fixture().sam) {
  const r = await person.request("GET", originPath(item));
  expect(r.status).toBe(200);
  expect(r.headers.get("cache-control")).toContain("no-store");
  const value = WorkLaunchRefresh.parse(r.body);
  expect(value.origin).toEqual({
    messageId: item.messageId,
    generation: item.generation,
    version: value.card.version,
    revision: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  expect(value.card.workCard?.sessionId).toBe(item.id);
  return value;
}
async function open(item: Launch, origin: WorkLaunchActionRef) {
  const r = await fixture().sam.request("POST", `${originPath(item)}/open`, { origin });
  expect(r.status).toBe(200);
  expect(r.headers.get("cache-control")).toContain("no-store");
  expect(WorkLaunchOpen.parse(r.body)).toEqual({ target: `/work-zone/${item.id}`, sessionId: item.id });
}
async function follow(item: Launch, enabled: boolean, origin?: WorkLaunchActionRef) {
  const r = await fixture().sam.request(
    enabled ? "PUT" : "DELETE",
    followPath(item),
    origin ? { origin } : undefined,
  );
  expect(r.status).toBe(200);
  expect(r.body).toEqual({ sessionId: item.id, following: enabled });
}
async function rows(item: Launch) {
  return (
    await fixture().su.query(
      `select f.user_id,f.epoch,f.revision,f.revoked_at,l.message_id
 from app.work_session_follows f left join app.work_launch_follows l
 using(organization_id,user_id,work_session_id,epoch)
 where f.organization_id=$1 and f.work_session_id=$2`,
      [fixture().orgA, item.id],
    )
  ).rows;
}

async function denied(item: Launch, origin: WorkLaunchActionRef, person = fixture().sam, hidden = true) {
  const endpoints: [string, string][] = [
    ["POST", `${originPath(item)}/open`],
    ["PUT", followPath(item)],
    ["DELETE", followPath(item)],
  ];
  if (hidden) endpoints.push(["GET", originPath(item)]);
  for (const [method, path] of endpoints) {
    const r = await person.request(method, path, method === "GET" ? undefined : { origin });
    expect(r.status).toBe(404);
    expect(r.headers.get("cache-control")).toContain("no-store");
    for (const text of [
      item.id,
      item.messageId,
      item.generation,
      world().deviceId,
      "Team Mac",
      "Review the private",
      "work-zone/",
    ])
      expect(JSON.stringify(r.body).includes(text)).toBe(false);
  }
}

it("binds duplicate clicks to one existing epoch and checks the exact viewer, message and session", async () => {
  const f = fixture(),
    item = await launch("channel");
  await run(item);
  const { origin, card } = await refresh(item);
  expect(card.following).toBe(false);
  await open(item, origin);
  await open(item, origin);
  expect(await rows(item)).toEqual([]);
  await denied(item, origin, f.eve);
  await denied(item, origin, f.luis);
  await denied(item, origin, f.victor, false);
  const switched = await launch("channel");
  await run(switched);
  await refresh(switched);
  await denied(switched, origin, f.sam, false);
  await denied(item, { ...origin, generation: randomUUID() }, f.sam, false);
  await denied(item, { ...origin, version: origin.version + 1 }, f.sam, false);
  expect(
    (await f.sam.request("POST", `${originPath(item)}/open`, { origin, target: "/unexpected" })).status,
  ).toBe(400);
  expect((await f.sam.request("PUT", followPath(item), { origin, userId: f.victorId })).status).toBe(400);
  expect(await rows(item)).toEqual([]);
  await Promise.all([follow(item, true, origin), follow(item, true, origin)]);
  const [entry] = await rows(item);
  expect(await rows(item)).toEqual([
    {
      epoch: expect.any(String),
      user_id: f.samId,
      revision: 1,
      message_id: item.messageId,
      revoked_at: null,
    },
  ]);
  expect((await refresh(item)).card.following).toBe(true);
  expect((await refresh(item, f.victor)).card.following).toBe(false);
  await Promise.all([follow(item, false, origin), follow(item, false, origin)]);
  expect(await rows(item)).toEqual([
    { ...entry, revision: 2, revoked_at: expect.any(Date), message_id: null },
  ]);
  await follow(item, true, origin);
  expect((await rows(item))[0].epoch).not.toBe(entry.epoch);
  const audit = await f.su.query(
    "select action from app.audit_events where session_id=$1 and action in ('work_session.followed','work_session.unfollowed') order by occurred_at",
    [item.id],
  );
  expect(audit.rows.map((a) => a.action)).toEqual([
    "work_session.followed",
    "work_session.unfollowed",
    "work_session.followed",
  ]);
  const extra = await f.su.query("select from app.message_card_follows where message_id=$1", [
    item.messageId,
  ]);
  expect(extra.rows).toHaveLength(0);
});

it.each(["channel", "thread", "ai_chat"] as const)(
  "retires an origin subscription at %s loss, even before a reconnect",
  async (kind) => {
    const f = fixture(),
      item = await launch(kind);
    await run(item);
    const { origin } = await refresh(item);
    await open(item, origin);
    await follow(item, true, origin);
    const [first] = await rows(item);
    expect(first.message_id).toBe(item.messageId);
    await item.revoke();
    expect(await rows(item)).toEqual([
      { ...first, revision: 2, revoked_at: expect.any(Date), message_id: null },
    ]);
    await denied(item, origin);
    if (kind === "thread") return;
    if (kind === "channel") {
      await ok(
        f.victor.request("POST", `/api/v1/channels/${item.source.conversationId}/members`, {
          kind: "user",
          id: f.samId,
        }),
      );
      await denied(item, origin, f.sam, false);
      const fresh = await refresh(item);
      expect(fresh.card.following).toBe(false);
      expect(fresh.origin.revision).not.toBe(origin.revision);
      await follow(item, true, fresh.origin);
      expect((await rows(item))[0].epoch).not.toBe(first.epoch);
    } else {
      await ok(
        f.victor.request("POST", `/api/v1/ai-chats/${item.source.conversationId}/grants`, {
          subject: { kind: "user", id: f.samId },
          level: "chat",
        }),
        201,
      );
      await denied(item, origin);
    }
  },
);

it("preserves a direct subscription while checking destination loss and regrant on each click", async () => {
  const f = fixture(),
    item = await launch("channel");
  await run(item);
  const { origin } = await refresh(item);
  await follow(item, true);
  const [direct] = await rows(item);
  expect(direct.message_id).toBeNull();
  await follow(item, true, origin);
  expect(await rows(item)).toEqual([direct]);
  await item.revoke();
  await denied(item, origin);
  expect(await rows(item)).toEqual([direct]);
  await follow(item, false);
  const next = await launch("channel");
  await run(next);
  const current = await refresh(next);
  await follow(next, true, current.origin);
  const rule = await ok(
    f.victor.request("POST", "/api/v1/permission-rules", {
      subjectKind: "user",
      subjectId: f.samId,
      scopeUnitId: world().unitId,
      permission: "work_session.read",
      effect: "deny",
    }),
  );
  try {
    await denied(next, current.origin);
    expect((await rows(next))[0].revoked_at).toBeInstanceOf(Date);
  } finally {
    await ok(f.victor.request("DELETE", `/api/v1/permission-rules/${rule.id}`));
  }
  expect((await refresh(next)).card.following).toBe(false);
});

it.each(["channel", "thread", "ai_chat"] as const)(
  "suppresses pending %s notifications after loss and never reactivates the epoch",
  async (kind) => {
    const f = fixture(),
      item = await launch(kind),
      promptId = await run(item);
    const { origin } = await refresh(item);
    await follow(item, true, origin);
    world().device.event(item.id, {
      type: "prompt.completed",
      promptId,
      usage: { inputTokens: 0, outputTokens: 0 },
    });
    await deviceBarrier(world().device);
    await settled(f.stack, f.orgA);
    const inbox = "/api/v1/me/notices";
    const list = async () => NoticeList.parse(await ok(f.sam.request("GET", inbox))).items;
    const {
      rows: [notice],
    } = await f.su.query(
      "select id from app.notices where link_ref_id=$1 and user_id=$2 and source_ref_id=$3 and kind='work_session.follow'",
      [item.id, f.samId, promptId],
    );
    expect(notice).toBeDefined();
    expect((await list()).some((n) => n.id === notice.id)).toBe(true);
    await denied(item, origin, f.sam, false);
    await item.revoke();
    expect((await f.sam.request("GET", `${inbox}/${notice.id}`)).status).toBe(404);
    expect((await list()).some((n) => n.id === notice.id)).toBe(false);
  },
);
