import { NoticeList } from "@ocw/contracts";
import { expect, it } from "vitest";
import { ok } from "../../testing-connectors";
import { useRecovery } from "../../testing-recovery";
import { composeDigest } from "./digest";

const f = useRecovery();
it("never projects a stored failure label, including after access is removed, on state responses, in digests or on realtime", async () => {
  const { s, user, noticeId, id, serverId, connectionId, detail, actor, core } = await f.block();
  const canary = "PRIVATE_LEGACY_CANARY";
  await s.su.query("update app.notices set title=$2,body=$2,silent=true where id=$1", [noticeId, canary]);
  const list = async () =>
    NoticeList.parse(await ok(user.request("GET", "/api/v1/me/notices"))).items.find(
      (n) => n.id === noticeId,
    );
  expect((await list())?.recovery).toEqual({
    cause: "connection_lost",
    work: "Review bookings",
    integration: "Books",
    target: { kind: "automation", automationId: id },
    action: { kind: "reconnect", serverId },
  });
  for (const who of [s.victor, s.alex, s.eve]) expect((await who.request("GET", detail)).status).toBe(404);
  const digest = await core.db.withTenant(actor, (tx) =>
    composeDigest(tx, core, { userId: actor.userId, localDate: "2026-11-04" }),
  );
  expect(digest?.noticeId).toBeTruthy();
  const stored = await s.su.query("select body from app.notices where id=$1", [digest?.noticeId]);
  expect(JSON.stringify(stored.rows)).not.toContain(canary);
  await s.su.query("update app.mcp_servers set org_enabled=false where id=$1", [serverId]);
  for (const projection of [
    await list(),
    await ok(user.request("GET", detail)),
    await ok(user.request("PATCH", detail, { state: "seen" })),
    await ok(
      user.request("PATCH", detail, {
        state: "snoozed",
        snoozedUntil: new Date(Date.now() + 180000).toISOString(),
      }),
    ),
  ]) {
    expect(projection).toMatchObject({ agentId: null, link: null, recovery: null, body: null });
    for (const restricted of [canary, "Books", "Review bookings", serverId, connectionId, id])
      expect(JSON.stringify(projection)).not.toContain(restricted);
  }
  const broadcast = (
    await s.su.query("select payload from app.stream_events where stream_id=$1 and type like 'notice.%'", [
      `user:${actor.userId}`,
    ])
  ).rows;
  expect(broadcast.length).toBeGreaterThan(0);
  for (const restricted of [canary, "Review bookings", "Books", serverId, connectionId, id])
    expect(JSON.stringify(broadcast)).not.toContain(restricted);
});
