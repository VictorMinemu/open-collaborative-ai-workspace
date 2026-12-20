import { randomUUID } from "node:crypto";
import { PermissionRule, PersonalExportChoices, PersonalExportStatus } from "@ocw/contracts";
import { expect, it } from "vitest";
import { readyExport } from "../../testing-exports";
import { makeNote, sharingFixture } from "../../testing-sharing";
import { ok } from "../../testing-tool-approvals";

const get = sharingFixture();
const api = "/api/v1/me/exports";
it("admits one generation, binds the caller's choices, and fences cancellation before cleanup", async () => {
  const f = get(),
    note = await makeNote(f.sam);
  const input = {
    idempotencyKey: randomUUID(),
    categories: ["files"],
    selected: [{ id: note.id, category: "files" }],
  };
  const send = () => f.sam.request("POST", api, input);
  const [a, b] = await Promise.all([send(), send()]);
  expect([a.status, b.status]).toEqual([202, 202]);
  const job = PersonalExportStatus.parse(a.body);
  expect(b.body).toEqual(job);
  expect(job).toMatchObject({ included: 1, status: "queued", completed: 0, excluded: [] });
  const path = `${api}/${job.id}`;
  expect((await f.sam.request("POST", api, { ...input, userId: f.samId })).status).toBe(400);
  expect((await f.sam.request("POST", api, { ...input, selected: undefined })).status).toBe(409);
  expect((await f.sam.request("POST", api, { ...input, idempotencyKey: randomUUID() })).status).toBe(409);
  for (const other of [f.alex, f.eve, f.victor]) {
    expect((await other.request("GET", path)).status).toBe(404);
    expect((await other.request("POST", `${path}/cancel`, {})).status).toBe(404);
    expect((await other.request("POST", api, input)).status).toBe(409);
  }
  expect(
    (await f.sam.request("POST", api, input, { headers: { origin: "https://different.invalid" } })).status,
  ).toBe(403);
  expect(
    (await f.sam.request("GET", path, undefined, { headers: { authorization: "Bearer unrelated" } })).status,
  ).toBeGreaterThanOrEqual(400);
  expect((await ok(f.sam.request("POST", `${path}/cancel`, {}))).status).toBe("cancelled");
  expect((await ok(send(), 202)).status).toBe("cancelled");
  const [first, second] = await Promise.all(
    Array.from({ length: 2 }, () =>
      f.sam.request("POST", api, { categories: ["tasks"], idempotencyKey: randomUUID() }),
    ),
  );
  if (!first || !second) throw new Error("Two requests expected");
  expect([first.status, second.status].sort()).toEqual([202, 409]);
  const empty = PersonalExportStatus.parse(first.status === 202 ? first.body : second.body);
  expect(empty.included).toBe(0);
  await ok(f.sam.request("POST", `${api}/${empty.id}/cancel`, {}));
  expect((await f.sam.request("POST", api, { ...input, idempotencyKey: randomUUID() })).status).toBe(429);
});
it("pages over eligible choices, never returning a name or cursor for a filtered item", async () => {
  const f = get();
  for (let i = 0; i < 27; i++) await makeNote(f.alex, `Stock ${i}.txt`);
  const first = PersonalExportChoices.parse(await ok(f.alex.request("GET", `${api}/choices?category=files`)));
  expect(first.items).toHaveLength(25);
  expect(first.nextCursor).toBe(first.items.at(-1)?.id);
  const second = PersonalExportChoices.parse(
    await ok(f.alex.request("GET", `${api}/choices?category=files&cursor=${first.nextCursor}`)),
  );
  expect(second.items).toHaveLength(2);
  expect(second.nextCursor).toBeNull();
  expect(new Set([...first.items, ...second.items].map((item) => item.id)).size).toBe(27);
});
it("retires only the affected owner's ready copy when self-management is withdrawn, even if later restored", async () => {
  const f = get();
  await makeNote(f.alex, "Policy change.txt");
  const alex = { client: f.alex, userId: f.alexId };
  const { issue, deliver, url, inspect, current, job } = await readyExport(f, ["files"], alex);
  expect(current.included).toBeGreaterThan(0);
  const { receipt } = await issue();
  const rules = "/api/v1/permission-rules";
  const prohibit = async (subjectId: string) =>
    PermissionRule.parse(
      await ok(
        f.victor.request("POST", rules, {
          subjectId,
          subjectKind: "user",
          scopeUnitId: null,
          permission: "account.manage",
          effect: "deny",
          pathPrefix: null,
          tool: null,
        }),
      ),
    );
  const remove = (id: string) => ok(f.victor.request("DELETE", `${rules}/${id}`));
  const unrelated = await prohibit(f.samId);
  expect((await inspect()).status).toBe("ready");
  await remove(unrelated.id);
  const lost = await prohibit(f.alexId);
  expect((await f.alex.request("GET", url)).status).toBe(403);
  const state = await f.su.query(
    `select e.status, r.revoked_at is not null as revoked,
      exists(select from app.personal_export_tombstones t
        join app.personal_export_parts p on p.id=t.part_id where p.export_id=e.id) as registered
     from app.personal_exports e join app.personal_export_receipts r on r.export_id=e.id where e.id=$1`,
    [job.id],
  );
  expect(state.rows).toEqual([{ status: "changed", revoked: true, registered: true }]);
  await remove(lost.id);
  expect((await inspect()).status).toBe("changed");
  expect((await deliver(receipt)).ok).toBe(false);
  expect((await f.alex.request("POST", `${url}/receipt`, {})).status).not.toBe(200);
});
