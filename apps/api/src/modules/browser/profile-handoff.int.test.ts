import { expect, it } from "vitest";
import { saveProfile } from "../../testing-profiles";
import {
  approvedAccount,
  approvedShared,
  browserPassword,
  heldFixture,
  privatePath,
  privateStack,
  proceed,
} from "./private-testing";

const setup = privateStack();
const finish = `${privatePath}/return`;
it("requires Hand back, discards the protected page and publishes one terminal status for the requester", async () => {
  const l = setup(),
    { s } = l;
  const p = { ...approvedAccount(), expiresAt: new Date(Date.now() + 600000).toISOString() };
  const id = await saveProfile(s.sam, p, browserPassword);
  const { operation, socket, ask } = await heldFixture(l, id);
  try {
    expect((await s.sam.request("POST", finish, operation)).status).toBe(409);
    expect((await proceed(l, operation)).body).toEqual({ status: "ready" });
    const opened = s.sandboxd.stats().calls.contextOpen;
    const send = () => s.sam.request("POST", finish, operation);
    const results = await Promise.all([send(), send()]);
    expect(results.filter((r) => r.status === 200).map((r) => r.body)).toEqual([{ status: "complete" }]);
    expect(s.sandboxd.stats().calls.contextOpen).toBe((opened ?? 0) + 1);
    const saved = await s.su.query(
      "select id,profile_id,profile_revision,expires_at,user_id,agent_id from app.browser_sessions where profile_id=$1",
      [id],
    );
    expect(saved.rowCount).toBe(1);
    expect(saved.rows[0]).toMatchObject({
      profile_id: id,
      profile_revision: 1,
      user_id: s.samId,
      agent_id: s.scoutId,
    });
    expect(Date.parse(saved.rows[0].expires_at)).toBeLessThanOrEqual(Date.parse(p.expiresAt));
    const pages = await s.su.query(
      "select id,closed_at,session_id,private_generation from app.browser_contexts where requested_for_user_id=$1 order by opened_at",
      [s.samId],
    );
    expect(pages.rows.find((r) => r.id === ask.contextId)?.closed_at).toBeTruthy();
    const active = pages.rows.filter((r) => !r.closed_at);
    expect(active).toHaveLength(1);
    expect(active[0].id).not.toBe(ask.contextId);
    expect(active[0]).toMatchObject({ session_id: saved.rows[0].id, private_generation: null });
    expect(
      (await s.su.query("select status from app.browser_signin_requests where id=$1", [ask.requestId]))
        .rows[0].status,
    ).toBe("signed_in");
    const events = await s.su.query(
      "select payload from app.stream_events where stream_id=$1 and payload->'cardAction'->'signIn'->>'status'='signed_in'",
      [`cell:${s.orgA}`],
    );
    expect(events.rowCount).toBe(1);
    const serialized = JSON.stringify(events.rows[0].payload);
    for (const value of [p.alias, p.username, p.password, id, operation.generation, operation.leaseId])
      expect(serialized.includes(value)).toBe(false);
  } finally {
    socket.close();
  }
});
it("checks live named access for the recipient and keeps their session separate", async () => {
  const l = setup(),
    { s } = l;
  const saved = (await s.su.query("select id from app.browser_sessions where user_id=$1", [s.samId])).rows;
  for (const row of saved) await s.sam.request("DELETE", `/api/v1/browser-sessions/${row.id}`);
  const id = await saveProfile(
    s.victor,
    { ...approvedShared(), kind: "shared", recipientIds: [s.samId] },
    "correct-horse-battery",
  );
  const { operation, socket } = await heldFixture(l, id);
  try {
    const r = await proceed(l, operation);
    expect(r.body).toEqual({ status: "ready" });
    expect((await s.sam.request("POST", finish, operation)).body).toEqual({ status: "complete" });
    const rows = await s.su.query("select user_id from app.browser_sessions where profile_id=$1", [id]);
    expect(rows.rows).toEqual([{ user_id: s.samId }]);
  } finally {
    socket.close();
  }
});

it("cannot submit the personal service fixture as a shareable registration", async () => {
  const l = setup(),
    { s } = l;
  const saved = (await s.su.query("select id from app.browser_sessions where user_id=$1", [s.samId])).rows;
  for (const row of saved) await s.sam.request("DELETE", `/api/v1/browser-sessions/${row.id}`);
  const id = await saveProfile(
    s.victor,
    { ...approvedAccount(), kind: "shared", recipientIds: [s.samId] },
    "correct-horse-battery",
  );
  const { operation, socket } = await heldFixture(l, id);
  try {
    expect((await proceed(l, operation)).body).toEqual({ status: "manual" });
    expect((await s.su.query("select id from app.browser_sessions where profile_id=$1", [id])).rowCount).toBe(
      0,
    );
  } finally {
    socket.close();
  }
});
