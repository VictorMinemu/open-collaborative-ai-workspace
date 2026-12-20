import { expect, it } from "vitest";
import { ok } from "../../testing-connectors";
import { meetingCalendar } from "../../testing-meeting-calendar";
import { startMeetingWorld } from "../../testing-meetings";
import { mobileUser, registerInstallation } from "../../testing-native-notices";
import { runNativeAlert } from "./native-delivery";

it("revalidates an owner-only due link, including list and snooze responses, and hides a withdrawn source", async () => {
  const w = await startMeetingWorld();
  try {
    await w.control({ moveMinutes: -3 });
    const a = await meetingCalendar(w);
    await a.settings({ remind: true });
    await w.core.db.withTenant(w.viewer, (tx) => w.core.jobs.sendInTx(tx, "meeting.due", {}));
    await w.core.jobs.drain("meeting.due");
    await w.core.jobs.drain("meeting.notify");
    const base = "/api/v1/me/notices";
    const list = async () => ok(w.sam.request("GET", base));
    const initial = await list();
    const notice = initial.items.find((i: { kind: string }) => i.kind === "meeting.due");
    expect(notice).toMatchObject({
      link: { kind: "meeting", occurrenceId: a.event.id },
      title: "Your meeting starts soon",
    });
    const path = base + "/" + notice.id;
    for (const other of [w.alex, w.victor, w.eve])
      expect((await other.request("GET", path)).status).toBe(404);
    const current = () => w.invoke("GET", a.path + "?notice=" + notice.id);
    expect((await current()).status).toBe(200);
    expect((await w.invoke("GET", a.path + "?notice=" + w.alexId)).status).toBe(404);
    await w.control({ moveMinutes: 90 });
    expect((await current()).status).toBe(404);
    const stale = await ok(w.sam.request("GET", path));
    expect(stale.link).toBeNull();
    expect(JSON.stringify(await list())).not.toContain(a.event.id);
    const snoozed = await ok(
      w.sam.request("PATCH", path, {
        state: "snoozed",
        snoozedUntil: new Date(Date.now() + 600000).toISOString(),
      }),
    );
    expect(snoozed.link).toBeNull();
    await ok(w.sam.request("DELETE", w.path + "/" + w.atlas));
    const disconnected = await ok(w.sam.request("GET", path));
    expect(disconnected.link).toBeNull();
    expect(JSON.stringify(disconnected)).not.toMatch(/Design review|Riley|Alex|primary/u);
  } finally {
    await w.stop();
  }
}, 240000);

it("expires the alert at the meeting start and rechecks opt-out after a delivery claim waits", async () => {
  const w = await startMeetingWorld();
  try {
    const installed = await registerInstallation(await mobileUser(w.stack.baseUrl));
    const held = await registerInstallation(await mobileUser(w.stack.baseUrl));
    await w.control({ moveMinutes: -3 });
    const a = await meetingCalendar(w);
    await a.settings({ remind: true });
    await w.core.db.withTenant(w.viewer, (tx) => w.core.jobs.sendInTx(tx, "meeting.due", {}));
    await w.core.jobs.drain("meeting.due");
    await w.core.jobs.drain("meeting.notify");
    const deliveries = await w.su.query<{ id: string; installation_id: string; bounded: boolean }>(
      `select d.id,d.installation_id,d.expires_at=o.starts_at as bounded
       from app.native_deliveries d join app.notices n on n.id=d.notice_id
       join app.meeting_occurrences o on o.id=n.link_ref_id
       where n.kind='meeting.due' and o.id=$1`,
      [a.event.id],
    );
    expect(deliveries.rowCount).toBe(2);
    let calls = 0;
    const run = (installationId: string) => {
      const deliveryId = deliveries.rows.find((row) => row.installation_id === installationId)!.id;
      return runNativeAlert(w.core, w.stack.built.approvals, { ...w.viewer, deliveryId }, async () => {
        calls++;
        return "accepted";
      });
    };
    await run(installed.installationId);
    expect(calls).toBe(1);
    // Allow the preflight to finish, then withdraw consent before the worker can lock this device.
    await w.su.query("begin");
    let pending: Promise<void> | undefined;
    try {
      await w.su.query("select id from app.native_installations where id=$1 for update", [
        held.installationId,
      ]);
      pending = run(held.installationId);
      await expect
        .poll(
          async () =>
            (
              await w.su.query("select state from app.native_deliveries where installation_id=$1", [
                held.installationId,
              ])
            ).rows[0]?.state,
          { timeout: 15000 },
        )
        .toBe("sending");
      await a.settings({ remind: false });
    } finally {
      await w.su.query("rollback");
      await pending;
    }
    expect.soft(calls).toBe(1);
    expect.soft(deliveries.rows.every((row) => row.bounded)).toBe(true);
    const result = await w.su.query(
      "select state,attempts from app.native_deliveries where installation_id=$1",
      [held.installationId],
    );
    expect(result.rows).toEqual([{ state: "skipped", attempts: 0 }]);
  } finally {
    await w.stop();
  }
}, 240000);
