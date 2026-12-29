import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { moveToNewOrganization } from "../../testing-dictation";
import { addMember } from "../../testing-hr";
import { messagingTest } from "./testing";

// Phase 34 (D-01, D-06, PWA-01, PWA-02): the organization switch and the member's own link. The switch is off by
// default; a member links only with the switch on, the resolver's `messaging.personal` and the risk acknowledged. Nobody
// else, an admin included, reads or changes that link.
const get = messagingTest();
const me = "/api/v1/me/whatsapp";
const settings = "/api/v1/messaging/personal-settings";
const linkBody = { scope: "chosen", riskAcknowledged: true } as const;

async function switchTo(on: boolean) {
  const s = get();
  await s.su.query(
    `insert into app.messaging_org_settings(organization_id, personal_whatsapp) values ($1, $2)
     on conflict (organization_id) do update set personal_whatsapp = excluded.personal_whatsapp`,
    [s.org, on],
  );
}
beforeEach(async () => {
  const s = get();
  await s.su.query("delete from app.messaging_personal where organization_id = $1", [s.org]);
  await s.su.query("delete from app.messaging_links where organization_id = $1 and mode = 'personal'", [
    s.org,
  ]);
  await s.su.query("delete from app.messaging_org_settings where organization_id = $1", [s.org]);
});

describe("the organization switch", () => {
  it("is off by default and a member cannot link while it is off", async () => {
    const s = get();
    const status = await s.member.client.request("GET", me);
    expect(status.status).toBe(200);
    expect(status.body).toEqual({ enabled: false, allowed: false, available: false, link: null });
    const admin = await s.admin.client.request("GET", settings);
    expect(admin.status).toBe(200);
    expect(admin.body).toEqual({ enabled: false, revision: 1, available: false, linkedCount: 0 });
    const refused = await s.member.client.request("POST", `${me}/link`, linkBody);
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ error: { code: "not_enabled" } });
    expect(
      (
        await s.su.query(
          "select 1 from app.messaging_links where mode = 'personal' and organization_id = $1",
          [s.org],
        )
      ).rowCount,
    ).toBe(0);
  });

  it("needs messaging.manage, the current revision, and audits the change with ids only", async () => {
    const s = get();
    expect(
      (await s.member.client.request("PUT", settings, { expectedRevision: 1, enabled: true })).status,
    ).toBe(403);
    expect((await s.member.client.request("GET", settings)).status).toBe(403);
    const on = await s.admin.client.request("PUT", settings, { expectedRevision: 1, enabled: true });
    expect(on.status).toBe(200);
    expect(on.body).toMatchObject({ enabled: true, revision: 2, linkedCount: 0 });
    const stale = await s.admin.client.request("PUT", settings, { expectedRevision: 1, enabled: false });
    expect(stale.status).toBe(409);
    const off = await s.admin.client.request("PUT", settings, { expectedRevision: 2, enabled: false });
    expect(off.body).toMatchObject({ enabled: false, revision: 3 });
    const audit = await s.su.query(
      `select user_id, resource_type, resource_id, metadata from app.audit_events
       where organization_id = $1 and action = 'messaging.personal_switch_changed' order by occurred_at`,
      [s.org],
    );
    expect(audit.rows).toHaveLength(2);
    expect(audit.rows[0]).toMatchObject({
      user_id: s.admin.userId,
      resource_type: "organization",
      resource_id: s.org,
    });
    // UUIDs are removed first: one can hold a run of seven digits (a flaky false positive, seen in 34-21).
    const noIds = JSON.stringify(audit.rows).replace(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu,
      "",
    );
    expect(noIds).not.toMatch(/\d{7,}/);
    expect(
      (await s.admin.client.request("PUT", settings, { expectedRevision: 3, enabled: true, members: [] }))
        .status,
    ).toBe(400);
  });
});

describe("the member's own link", () => {
  it("refuses a member the resolver denies, and a request without the risk acknowledged", async () => {
    const s = get();
    await switchTo(true);
    const person = await addMember(s.stack, s.admin.client, `Unit Person ${randomUUID().slice(0, 6)}`);
    const unit = randomUUID();
    await s.su.query(
      "insert into app.org_units (id, organization_id, kind, name, path) values ($1, $2, 'team', 'Sales', ARRAY[$1]::uuid[])",
      [unit, s.org],
    );
    await s.su.query(
      "insert into app.unit_memberships (organization_id, unit_id, user_id) values ($1, $2, $3)",
      [s.org, unit, person.userId],
    );
    await s.su.query(
      `insert into app.permission_rules (organization_id, scope_unit_id, subject_kind, subject_id, permission, effect)
       values ($1, $2, 'everyone', null, 'messaging.personal', 'deny')`,
      [s.org, unit],
    );
    const denied = await person.client.request("POST", `${me}/link`, linkBody);
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ error: { code: "not_allowed" } });
    expect((await person.client.request("GET", me)).body).toMatchObject({
      enabled: true,
      allowed: false,
      link: null,
    });
    expect((await s.member.client.request("POST", `${me}/link`, { scope: "chosen" })).status).toBe(400);
    expect(
      (await s.member.client.request("POST", `${me}/link`, { ...linkBody, riskAcknowledged: false })).status,
    ).toBe(400);
    expect(
      (await s.member.client.request("POST", `${me}/link`, { ...linkBody, userId: s.admin.userId })).status,
    ).toBe(400);
    // A cross-site request never creates a link.
    expect(
      (
        await s.member.client.request("POST", `${me}/link`, linkBody, {
          headers: { origin: "https://evil.test" },
        })
      ).status,
    ).toBe(403);
  });

  it("creates one link for the member and reuses it, readable by the owner only", async () => {
    const s = get();
    await switchTo(true);
    const created = await s.member.client.request("POST", `${me}/link`, { ...linkBody, retentionDays: 7 });
    expect(created.status).toBe(200);
    const link = (created.body as { link: Record<string, unknown> }).link;
    expect(link).toMatchObject({
      status: "setup",
      scope: "chosen",
      suggest: false,
      historyDays: 7,
      retentionDays: 7,
      allowSend: false,
      chosenCount: 0,
      masked: null,
    });
    const rows = await s.su.query(
      `select l.mode, l.owner_user_id, l.created_by, l.risk_by, l.retention_by, l.retention_days, l.risk_at is not null as risk,
              p.scope, p.history_days, p.retention_days as kept, p.allow_send, p.risk_acknowledged_at is not null as acknowledged
         from app.messaging_links l join app.messaging_personal p on p.link_id = l.id
        where l.organization_id = $1 and l.mode = 'personal'`,
      [s.org],
    );
    expect(rows.rows).toEqual([
      {
        mode: "personal",
        owner_user_id: s.member.userId,
        created_by: s.member.userId,
        risk_by: s.member.userId,
        retention_by: s.member.userId,
        retention_days: 7,
        risk: true,
        scope: "chosen",
        history_days: 7,
        kept: 7,
        allow_send: false,
        acknowledged: true,
      },
    ]);
    const again = await s.member.client.request("POST", `${me}/link`, {
      scope: "chosen",
      suggest: true,
      riskAcknowledged: true,
    });
    expect(again.status).toBe(200);
    expect((again.body as { link: { id: string } }).link.id).toBe(link.id);
    expect(
      (
        await s.su.query(
          "select count(*)::int as n from app.messaging_links where organization_id = $1 and mode = 'personal'",
          [s.org],
        )
      ).rows[0].n,
    ).toBe(1);
    const audits = await s.su.query(
      "select metadata from app.audit_events where action = 'messaging.personal_link_created' and resource_id = $1",
      [link.id],
    );
    expect(audits.rowCount).toBe(1);

    const own = await s.member.client.request("GET", me);
    expect(own.headers.get("cache-control")).toBe("private, no-store");
    expect(own.body).toMatchObject({ enabled: true, allowed: true, link: { id: link.id } });
    // Another member and an admin never see it.
    const other = await addMember(s.stack, s.admin.client, `Other ${randomUUID().slice(0, 6)}`);
    expect((await other.client.request("GET", me)).body).toMatchObject({ enabled: true, link: null });
    expect((await s.admin.client.request("GET", me)).body).toMatchObject({ link: null });
    const view = await s.admin.client.request("GET", settings);
    expect(view.headers.get("cache-control")).toBe("private, no-store");
    expect(view.body).toEqual({ enabled: true, revision: 1, available: false, linkedCount: 1 });
    expect(JSON.stringify(view.body)).not.toContain(s.member.userId);
    // The admin's own link call creates the admin's own link, never touches the member's.
    const adminLink = await s.admin.client.request("POST", `${me}/link`, linkBody);
    expect((adminLink.body as { link: { id: string } }).link.id).not.toBe(link.id);
    expect((await s.admin.client.request("GET", settings)).body).toMatchObject({ linkedCount: 2 });
    for (const path of [me, `${me}/link`])
      expect(
        (
          await s.member.client.request(
            path === me ? "GET" : "POST",
            path,
            path === me ? undefined : linkBody,
          )
        ).headers.get("cache-control"),
      ).toBe("private, no-store");
  });

  it("shows another organization's admin a count of zero", async () => {
    const s = get();
    await switchTo(true);
    await s.member.client.request("POST", `${me}/link`, linkBody);
    const foreign = await addMember(
      s.stack,
      s.admin.client,
      `Foreign Admin ${randomUUID().slice(0, 6)}`,
      "admin",
    );
    const orgB = await moveToNewOrganization(s.su, foreign.userId, "admin");
    const view = await foreign.client.request("GET", settings);
    expect(view.status).toBe(200);
    expect(view.body).toMatchObject({ enabled: false, linkedCount: 0 });
    expect((await foreign.client.request("GET", me)).body).toMatchObject({ enabled: false, link: null });
    // Turning on the other organization's switch changes nothing here.
    expect(
      (await foreign.client.request("PUT", settings, { expectedRevision: 1, enabled: true })).status,
    ).toBe(200);
    expect(
      (
        await s.su.query(
          "select personal_whatsapp from app.messaging_org_settings where organization_id = $1",
          [orgB],
        )
      ).rows[0],
    ).toEqual({ personal_whatsapp: true });
    expect((await s.admin.client.request("GET", settings)).body).toMatchObject({
      enabled: true,
      linkedCount: 1,
    });
  });
});
