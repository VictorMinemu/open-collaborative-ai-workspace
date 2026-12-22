import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ok } from "../../testing-connectors";
import { type MeetingWorld, startMeetingWorld } from "../../testing-meetings";
import { meetingSource } from "./index";

let w: MeetingWorld;
beforeAll(async () => {
  w = await startMeetingWorld();
}, 240000);
afterAll(async () => {
  await w?.stop();
});
async function selected() {
  const api = meetingSource(w.core, w.viewer);
  const accounts = await api.accounts();
  expect(accounts.map((x) => x.status)).toEqual(["connected", "connected"]);
  const first = accounts.find((a) => a.account === "account:" + w.atlas)!;
  expect(first.calendar && first.recordings).toBe(true);
  return { api, binding: { serverId: w.serverId, account: first.account, version: first.version } };
}
it("selects the approved exact account through the guarded connector, keeping it across a default switch", async () => {
  const { api, binding } = await selected();
  await w.setDefault(w.summit);
  const list = await api.recordings(binding);
  const recording = list.items[0]!;
  expect(JSON.stringify(list)).not.toContain("transcript text");
  const result = await api.transcript({ ...binding, id: recording.id, revision: recording.revision });
  expect(result.ranges[0]?.text.includes("atlas")).toBe(true);
  expect((await w.control()).calls.every((c) => c.account === "atlas")).toBe(true);
  expect(w.globalFakeCalls).toHaveLength(0);
  expect(w.logs.join("")).not.toContain("fixture-atlas");
});
it("forbids a different member or tenant, missing catalog entry, per-tool denial and untrusted source handles before dispatch", async () => {
  const { api, binding } = await selected();
  const count = await w.count();
  for (const actor of [
    { organizationId: w.orgA, userId: w.alexId },
    { organizationId: w.orgB, userId: w.eveId },
  ]) {
    await expect(meetingSource(w.core, actor).recordings(binding)).rejects.toThrow();
  }
  for (const extra of [
    { account: "account:" + w.summit },
    { serverId: randomUUID() },
    { url: "http://invalid.test" },
    { account: "default" },
  ])
    await expect(api.recordings({ ...binding, ...extra })).rejects.toThrow();
  await w.control({ unsupported: true });
  await expect(api.recordings(binding)).rejects.toMatchObject({ code: "meeting_unsupported" });
  await w.control({ unsupported: false });
  const [tool] = (
    await w.su.query(
      "select openclaw_name from app.mcp_server_tools where server_id=$1 and name='plaud_recordings_list'",
      [w.serverId],
    )
  ).rows;
  const policy = await ok(
    w.victor.request("POST", "/api/v1/tool-approval-policies", {
      scopeUnitId: null,
      toolPattern: tool.openclaw_name,
      mode: "always",
      approverKind: "requester",
    }),
    201,
  );
  await expect(api.recordings(binding)).rejects.toMatchObject({ code: "meeting_approval_required" });
  await w.su.query("delete from app.tool_approval_policies where id=$1", [policy.id]);
  expect(await w.count()).toBe(count);
});
it("a changed origin, reconnect and disconnection revoke previous selections even when labels coincide", async () => {
  const { api, binding } = await selected();
  const count = await w.count();
  const {
    rows: [before],
  } = await w.su.query("select url from app.mcp_servers where id=$1", [w.serverId]);
  await w.su.query("update app.mcp_servers set url=url||'/changed' where id=$1", [w.serverId]);
  await expect(api.recordings(binding)).rejects.toThrow();
  await w.su.query("update app.mcp_servers set url=$2 where id=$1", [w.serverId, before.url]);
  await w.reconnect(w.atlas);
  await expect(api.recordings(binding)).rejects.toThrow();
  const next = await selected();
  expect(next.binding.version).not.toBe(binding.version);
  await ok(w.sam.request("DELETE", w.path + "/" + w.atlas));
  await expect(api.recordings(next.binding)).rejects.toThrow();
  expect(await w.count()).toBe(count);
});
it("a shared or bot account on the same server is never a meeting source, whatever id the binding names (07.40 D-04)", async () => {
  // The earlier case disconnected one account: the person's remaining own account is the source here.
  const api = meetingSource(w.core, w.viewer);
  const own = await api.accounts();
  expect(own.length).toBeGreaterThan(0);
  const first = own[0]!;
  const binding = { serverId: w.serverId, account: first.account, version: first.version };
  const count = await w.count();
  const {
    rows: [shared],
  } = await w.su.query(
    `insert into app.connector_accounts (organization_id, server_id, custody, method, audience_kind, label, label_key,
       aad_form, status)
     values ($1, $2, 'org', 'oauth', 'company', 'info@', 'info@', 4, 'connected') returning id`,
    [w.orgA, w.serverId],
  );
  try {
    // The listing keeps the person's own two accounts only; a binding naming the company account is refused.
    expect((await api.accounts()).map((a) => a.account)).toEqual(own.map((a) => a.account));
    await expect(api.recordings({ ...binding, account: "account:" + shared.id })).rejects.toMatchObject({
      code: "meeting_not_connected",
    });
    expect(await w.count()).toBe(count);
  } finally {
    await w.su.query("delete from app.connector_accounts where id=$1", [shared.id]);
  }
});
