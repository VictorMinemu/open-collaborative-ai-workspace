import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ok, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { exportSnapshot, revalidateExport } from "./export-projection";

let s: SandboxStack;
beforeAll(async () => {
  s = await startSandboxStack();
}, 180000);
afterAll(async () => {
  await s?.stop();
});
async function room() {
  const id = String(
    (
      await ok(
        s.victor.request("POST", "/api/v1/channels", {
          name: `room-${randomUUID().slice(0, 8)}`,
          visibility: "private",
        }),
      )
    ).id,
  );
  await ok(s.victor.request("POST", `/api/v1/channels/${id}/members`, { kind: "user", id: s.samId }));
  return id;
}
function snapshot(id: string, org = s.orgA, user = s.samId) {
  const core = s.stack.built.core;
  return core.db.withTenant({ organizationId: org, userId: user }, (tx) =>
    exportSnapshot(tx, core, user, id),
  );
}
function check(initial: Awaited<ReturnType<typeof snapshot>>) {
  const core = s.stack.built.core;
  return core.db.withTenant({ organizationId: s.orgA, userId: s.samId }, (tx) =>
    revalidateExport(tx, core, s.samId, initial),
  );
}
const post = async (id: string, body: string, extra: Record<string, unknown> = {}) =>
  String((await ok(s.victor.request("POST", `/api/v1/conversations/${id}/messages`, { body, ...extra }))).id);
it("exports equal-time roots, all replies and viewer-only quotes in one chronological order", async () => {
  const id = await room();
  const root = await post(id, "Release notes");
  await post(id, "First question", { threadRootId: root, quotedMessageId: root });
  await s.su.query(
    `insert into app.messages(organization_id,conversation_id,author_kind,author_id,seq,thread_id,body)
 select $1,$2,'user',$3,n+100,case when n%2=0 then $4::uuid else null end,'row '||n from generate_series(1,520) n`,
    [s.orgA, id, s.victorId, root],
  );
  const initial = await snapshot(id);
  expect(initial.rows).toHaveLength(522);
  expect(initial.rows[1]).toMatchObject({ body: "First question", reply: 1 });
  expect(initial.rows[1]?.quote).toContain("Release notes");
  expect(initial.rows.at(-1)).toMatchObject({ body: "row 520", reply: 1 });
  expect(JSON.stringify(initial.rows)).not.toContain(root);
  await check(initial);
  await ok(s.victor.request("PATCH", `/api/v1/messages/${root}`, { body: "Updated notes" }));
  await expect(check(initial)).rejects.toMatchObject({ statusCode: 409, code: "export_changed" });
  const edited = await snapshot(id);
  expect(edited.rows[1]?.quote).toContain("Updated notes");
  await ok(s.victor.request("DELETE", `/api/v1/messages/${root}`));
  await expect(check(edited)).rejects.toMatchObject({ statusCode: 409 });
  const after = await snapshot(id);
  expect(JSON.stringify(after.rows)).not.toContain("Updated notes");
  expect(after.rows[0]).toMatchObject({ quote: "Original message unavailable", reply: "unavailable" });
});
it("refuses drift, lost audience, foreign tenants, active generation and unrecognized identifiers", async () => {
  const id = await room();
  await post(id, "A message");
  const initial = await snapshot(id);
  await post(id, "After watermark");
  await expect(check(initial)).rejects.toMatchObject({ statusCode: 409 });
  const current = await snapshot(id);
  await expect(snapshot(id, s.orgB, s.eveId)).rejects.toMatchObject({ statusCode: 404 });
  await expect(snapshot(randomUUID())).rejects.toMatchObject({ statusCode: 404 });
  await s.su.query("update app.messages set status='streaming' where conversation_id=$1", [id]);
  await expect(snapshot(id)).rejects.toMatchObject({ statusCode: 409, code: "export_active" });
  await ok(s.victor.request("DELETE", `/api/v1/channels/${id}/members/user/${s.samId}`));
  await expect(check(current)).rejects.toMatchObject({ statusCode: 404 });
  await expect(snapshot(id)).rejects.toMatchObject({ statusCode: 404 });
});
it("refuses 5001 rows without releasing a truncated artifact", async () => {
  const id = await room();
  await s.su.query(
    `insert into app.messages(organization_id,conversation_id,author_kind,author_id,seq,body)
 select $1,$2,'user',$3,n,'x' from generate_series(1,5001) n`,
    [s.orgA, id, s.victorId],
  );
  await expect(snapshot(id)).rejects.toMatchObject({ statusCode: 413 });
}, 30000);
