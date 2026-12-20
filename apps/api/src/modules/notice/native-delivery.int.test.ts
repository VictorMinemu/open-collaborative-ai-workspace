import { randomUUID } from "node:crypto";
import { NativeBinding } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { runProbes } from "../../../../../scripts/chmu-probes";
import { type NoticeInput, openApprovalNotice } from "../../lib/notices";
import type { TestClient } from "../../testing";
import {
  installationHandle,
  installationPath,
  mobileUser,
  registerInstallation,
  testDevice,
} from "../../testing-native-notices";
import { ok, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { composeDigest } from "./digest";
import { queueNativeAlert, runNativeAlert } from "./native-delivery";

let w: SandboxStack;
let phone: TestClient, binding: NativeBinding;
const stack = () => w.stack.built;
const ctx = () => ({ organizationId: w.orgA, userId: w.samId });
const path = "/api/v1/me/notices/";
beforeAll(async () => {
  w = await startSandboxStack();
  phone = await mobileUser(w.stack.baseUrl);
  binding = await registerInstallation(phone);
}, 180000);
afterAll(async () => {
  await w?.stop();
});

const marker = "private alert " + runProbes().notice;
function write(data: Partial<NoticeInput> = {}) {
  const { core } = stack();
  return core.db.withTenant({ organizationId: w.orgA, userId: null }, async (tx) =>
    core.notices!.write(tx, { kind: "reminder", title: "Review", body: marker, userId: w.samId, ...data }),
  );
}
async function deliveries(id: string) {
  const { rows } = await w.su.query(
    "select id,installation_id,revision,state,attempts from app.native_deliveries where notice_id=$1 order by id",
    [id],
  );
  return rows as { id: string; installation_id: string; revision: number; state: string; attempts: number }[];
}
function fire(id: string, send: Parameters<typeof runNativeAlert>[3], other = false) {
  return runNativeAlert(
    stack().core,
    stack().approvals,
    { ...(other ? { organizationId: w.orgB, userId: w.eveId } : ctx()), deliveryId: id },
    send,
  );
}
const notice = async (data: Partial<NoticeInput> = {}) => {
  const row = await write(data);
  if (!row) throw new Error("Expected a live notification");
  const records = await deliveries(row.id);
  expect(records).toHaveLength(1);
  return { noticeId: row.id, deliveryId: records[0]!.id };
};
it("commits one ids-only intent per current installation alongside the notice and no orphan on rollback", async () => {
  const { core } = stack();
  const dedupeKey = randomUUID();
  await expect(
    core.db.withTenant(ctx(), async (tx) => {
      await core.notices!.write(tx, { kind: "reminder", title: "Prepare", userId: w.samId, dedupeKey });
      throw new Error("roll back");
    }),
  ).rejects.toThrow("roll back");
  expect((await w.su.query("select id from app.native_deliveries")).rowCount).toBe(0);
  const first = await notice({ dedupeKey });
  expect(await write({ dedupeKey })).toBeNull();
  await core.db.withTenant(ctx(), async (tx) =>
    queueNativeAlert(tx, core, { userId: w.samId, noticeId: first.noticeId }),
  );
  expect(await deliveries(first.noticeId)).toEqual([
    {
      id: first.deliveryId,
      installation_id: binding.installationId,
      revision: 1,
      state: "queued",
      attempts: 0,
    },
  ]);
  const jobs = await w.su.query(
    "select data from pgboss.job where name='notice.native_alert' and data->>'deliveryId'=$1",
    [first.deliveryId],
  );
  expect(jobs.rows).toEqual([{ data: { ...ctx(), deliveryId: first.deliveryId } }]);
  let calls = 0;
  const send = async () => {
    calls++;
    return "accepted" as const;
  };
  await fire(first.deliveryId, send, true);
  expect(calls).toBe(0);
  await Promise.all([fire(first.deliveryId, send), fire(first.deliveryId, send)]);
  await fire(first.deliveryId, send);
  expect(calls).toBe(1);
  expect((await deliveries(first.noticeId))[0]).toMatchObject({ state: "sent", attempts: 1 });
  const other = await mobileUser(w.stack.baseUrl);
  const second = await registerInstallation(other);
  const all = await write();
  expect((await deliveries(all!.id)).map((d) => d.installation_id).sort()).toEqual(
    [binding.installationId, second.installationId].sort(),
  );
  await ok(other.request("POST", installationPath + "/revoke", installationHandle(second)));
  expect((await deliveries(all!.id)).find((d) => d.installation_id === second.installationId)?.state).toBe(
    "skipped",
  );
});

it("drops suppressed, muted, snoozed, changed, expired and unowned sources without leaking an alert", async () => {
  const { core } = stack();
  let sent = 0;
  const send = async () => {
    sent++;
    return "accepted" as const;
  };
  const opts = { kind: "agent.notice", agentId: w.scoutId } as const;
  const pending = await notice(opts);
  expect((await w.sam.request("POST", "/api/v1/me/notice-mutes", { kind: opts.kind })).status).toBe(204);
  expect(await write(opts)).toBeNull();
  await fire(pending.deliveryId, send);
  expect((await w.sam.request("DELETE", "/api/v1/me/notice-mutes/" + opts.kind)).status).toBe(204);
  await w.su.query(
    "insert into app.person_preferences(organization_id,user_id,digest_enabled) values($1,$2,true) on conflict(organization_id,user_id) do update set digest_enabled=true",
    [w.orgA, w.samId],
  );
  const silent = await write(opts);
  expect(silent?.silent).toBe(true);
  expect(await deliveries(silent!.id)).toEqual([]);
  const daily = () =>
    core.db.withTenant(ctx(), (tx) =>
      composeDigest(tx, core, {
        userId: w.samId,
        localDate: new Date().toISOString().slice(0, 10),
      }),
    );
  const digest = await daily();
  if (!digest) throw new Error("A released summary was expected");
  expect(await daily()).toBeNull();
  const digestJobs = await deliveries(digest.noticeId);
  expect(digestJobs).toHaveLength(1);
  let summaries = 0;
  await fire(digestJobs[0]!.id, async () => {
    summaries++;
    return "accepted";
  });
  expect(summaries).toBe(1);
  expect(await deliveries(silent!.id)).toEqual([]);
  await w.su.query("update app.person_preferences set digest_enabled=false where user_id=$1", [w.samId]);
  for (const change of [
    { state: "done" },
    { state: "snoozed", snoozedUntil: new Date(Date.now() + 3600000).toISOString() },
  ]) {
    const n = await notice();
    await ok(w.sam.request("PATCH", path + n.noticeId, change));
    await fire(n.deliveryId, send);
    expect((await deliveries(n.noticeId))[0]?.state).toBe("skipped");
  }
  const gone = await notice();
  await w.su.query("update app.native_deliveries set expires_at=now()-interval '1 second' where id=$1", [
    gone.deliveryId,
  ]);
  await fire(gone.deliveryId, send);
  expect((await deliveries(gone.noticeId))[0]).toMatchObject({ state: "skipped", attempts: 0 });
  const old = await notice();
  binding = NativeBinding.parse(
    await ok(
      phone.request("POST", installationPath + "/rotate", {
        ...installationHandle(binding),
        ...testDevice(),
      }),
    ),
  );
  await fire(old.deliveryId, send);
  const id = randomUUID();
  await core.db.withTenant(ctx(), (tx) =>
    openApprovalNotice(tx, core, {
      userId: w.samId,
      approvalId: id,
      link: { kind: "approval", approvalId: id },
    }),
  );
  const rows = await w.su.query("select id from app.notices where dedupe_key=$1", ["approval:" + id]);
  const d = await deliveries(rows.rows[0].id);
  expect(d).toHaveLength(1);
  await fire(d[0]!.id, send);
  expect(sent).toBe(0);
  expect((await deliveries(rows.rows[0].id))[0]?.state).toBe("skipped");
});

it("expires abandoned work without retrying an ambiguous send or extending a queued alert", async () => {
  const started = await notice(),
    queued = await notice(),
    fresh = await notice();
  await w.su.query("update app.native_deliveries set state='sending',attempts=1 where id=$1", [
    started.deliveryId,
  ]);
  await w.su.query(
    "update app.native_deliveries set expires_at=now()-interval '1 second' where id in ($1,$2)",
    [started.deliveryId, queued.deliveryId],
  );
  const { jobs } = stack().core;
  await stack().core.db.withTenant(ctx(), (tx) => jobs.sendInTx(tx, "notice.native_sweep", {}));
  expect(await jobs.drain("notice.native_sweep")).toBe(1);
  expect((await deliveries(started.noticeId))[0]).toMatchObject({ state: "unknown", attempts: 1 });
  expect((await deliveries(queued.noticeId))[0]).toMatchObject({ state: "skipped", attempts: 0 });
  expect((await deliveries(fresh.noticeId))[0]).toMatchObject({ state: "queued", attempts: 0 });
  let calls = 0;
  const send = async () => {
    calls++;
    return "accepted" as const;
  };
  for (const target of [started, queued, fresh]) await fire(target.deliveryId, send);
  expect(calls).toBe(1);
});

it("retries only bounded known rejections, fences unknown outcomes and retires a terminal token", async () => {
  for (const outcome of ["retry", "unknown", "throw", "gone"] as const) {
    const n = await notice();
    let calls = 0;
    const send = async () => {
      calls++;
      if (outcome === "throw") throw new Error(marker);
      return outcome;
    };
    for (let attempt = 0; attempt < 4; attempt++)
      await fire(n.deliveryId, send).catch((err: unknown) => {
        expect(outcome).toBe("retry");
        expect(String(err).includes(marker)).toBe(false);
      });
    const count = outcome === "retry" ? 3 : 1;
    expect(calls).toBe(count);
    expect((await deliveries(n.noticeId))[0]).toMatchObject({
      state: outcome === "throw" || outcome === "unknown" ? "unknown" : "failed",
      attempts: count,
    });
  }
  expect(
    (await phone.request("POST", installationPath + "/status", installationHandle(binding))).status,
  ).toBe(404);
  expect(w.logs.some((line) => line.includes(marker))).toBe(false);
  const audit = await w.su.query("select metadata from app.audit_events where action like 'native.%'");
  expect(audit.rowCount).toBeGreaterThan(0);
  expect(JSON.stringify(audit.rows).includes(marker)).toBe(false);
});
