import { expect, it } from "vitest";
import { builtParts, readyExport } from "../../testing-exports";
import { makeNote, sharingFixture } from "../../testing-sharing";
import { purgeExport, runExportSweep } from "./cleanup";
import { ExportPart, partKey } from "./part-store";

const get = sharingFixture();
it("fences expired copies on lookup and proves absence after the bounded write horizon, even when the first deletion fails", async () => {
  const f = get(),
    { core, storage } = f.stack.built;
  if (!storage) throw new Error("Private store unavailable");
  await makeNote(f.sam);
  const { ticket, job, issue, inspect, deliver } = await readyExport(f);
  const { receipt } = await issue();
  const part = ExportPart.parse((await builtParts(f, job.id))[0]);
  const key = partKey(part);
  expect((await storage.head(key))?.size).toBe(part.bytes);
  const tombstone = async () =>
    (await f.su.query("select * from app.personal_export_tombstones where part_id=$1", [part.partId]))
      .rows[0];
  await f.su.query("update app.personal_exports set expires_at=clock_timestamp() where id=$1", [job.id]);
  expect((await inspect()).status).toBe("expired");
  expect((await deliver(receipt)).ok).toBe(false);
  expect((await tombstone()).absent_at).toBeNull();
  const removes: string[][] = [];
  await purgeExport(
    core,
    {
      ...storage,
      async remove(keys) {
        removes.push(keys);
        throw new Error("Storage unavailable");
      },
    },
    ticket.organizationId,
    ticket.exportId,
  );
  expect(removes).toEqual([[key]]);
  expect(await tombstone()).toMatchObject({ failures: 1, absent_at: null });
  const due = () =>
    f.su.query("update app.personal_export_tombstones set retry_at=clock_timestamp() where part_id=$1", [
      part.partId,
    ]);
  await due();
  await purgeExport(core, storage, f.orgB, job.id);
  expect(await storage.head(key)).not.toBeNull();
  await runExportSweep(core, storage);
  expect(await storage.head(key)).toBeNull();
  const first = await tombstone();
  expect(first.first_absent_at).not.toBeNull();
  expect(first.absent_at).toBeNull();
  // A simulated late completion must be swept again. Even after the horizon
  // it is never enough to conclude absence from a successful DELETE alone.
  await storage.put(key, Buffer.from("Late private bytes"), "application/octet-stream");
  await f.su.query(
    "update app.personal_export_tombstones set verify_after=clock_timestamp(),retry_at=clock_timestamp() where part_id=$1",
    [part.partId],
  );
  await runExportSweep(core, storage);
  expect(await storage.head(key)).toBeNull();
  expect((await tombstone()).absent_at).toBeNull();
  await due();
  await runExportSweep(core, {
    ...storage,
    async head() {
      throw new Error("Unavailable");
    },
  });
  expect((await tombstone()).failures).toBeGreaterThan(0);
  expect((await tombstone()).absent_at).toBeNull();
  await due();
  await runExportSweep(core, storage);
  await due();
  await runExportSweep(core, storage);
  const complete = await tombstone();
  expect(complete.absent_at).not.toBeNull();
  expect(complete.absent_at.getTime()).toBeGreaterThanOrEqual(complete.verify_after.getTime());
  expect(await runExportSweep(core, storage)).toBe(0);
});
it("revokes receipts and registers deletion on deactivation before the next sweep", async () => {
  const f = get(),
    { core, storage } = f.stack.built;
  const { job, issue, deliver } = await readyExport(f, ["tasks"]);
  const { receipt } = await issue();
  expect((await f.victor.request("POST", `/api/v1/members/${f.samId}/deactivate`)).status).toBe(200);
  expect((await deliver(receipt)).ok).toBe(false);
  const [state] = (
    await f.su.query(
      `select e.status,r.revoked_at,t.absent_at from app.personal_exports e join app.personal_export_receipts r on e.id=r.export_id
  join app.personal_export_parts p on p.export_id=e.id join app.personal_export_tombstones t on t.part_id=p.id where e.id=$1`,
      [job.id],
    )
  ).rows;
  expect(state.status).toBe("changed");
  expect(state.revoked_at).toBeTruthy();
  expect(state.absent_at).toBeNull();
  expect(await runExportSweep(core, storage)).toBeGreaterThan(0);
});
