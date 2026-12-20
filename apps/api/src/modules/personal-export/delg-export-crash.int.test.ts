import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { builtParts, queueExport } from "../../testing-exports";
import { makeNote, sharingFixture } from "../../testing-sharing";
import { runExportSweep } from "./cleanup";
import { exportContext } from "./context";
import { claimExport, readAsOwner } from "./lease";
import { completePart, intendPart, writePart } from "./part-ledger";
import { partKey } from "./part-store";
import { buildExport } from "./worker";

const get = sharingFixture();
it("recovers abandoned intents and writes without ever reviving the first attempt", async () => {
  const f = get(),
    { core, memory, storage } = f.stack.built;
  if (!storage) throw new Error("Private store unavailable");
  await makeNote(f.sam);
  const { ticket, inspect, job } = await queueExport(f);
  const data = Buffer.from("An unfinished part");
  const digest = createHash("sha256").update(data).digest("hex");
  for (const n of [1, 2]) {
    const lease = await claimExport(core, ticket);
    if (!lease) throw new Error("Expected a lease");
    const part = await intendPart(core, lease, 1, data.length, digest);
    if (n === 2) await storage.put(partKey(part), data, "application/octet-stream");
    expect(await claimExport(core, ticket)).toBeNull();
    await f.su.query("update app.personal_export_attempts set lease_until=clock_timestamp() where id=$1", [
      lease.attemptId,
    ]);
    await expect(
      readAsOwner(exportContext(core, { storage, memory }), lease, async () => true),
    ).rejects.toThrow();
    await runExportSweep(core, storage);
    await expect(completePart(core, lease, part)).rejects.toThrow();
    await expect(writePart(core, storage, lease, 2, data, AbortSignal.timeout(3000))).rejects.toThrow();
    expect((await inspect()).status).toBe("queued");
    expect(
      (await f.su.query("select part_id from app.personal_export_tombstones where part_id=$1", [part.partId]))
        .rows,
    ).toHaveLength(1);
  }
  expect(await buildExport(core, { storage, memory }, ticket)).toBe(true);
  expect((await inspect()).status).toBe("ready");
  const published = await builtParts(f, job.id);
  expect(published).toHaveLength(1);
  const rows = (
    await f.su.query(
      "select id,result from app.personal_export_attempts where export_id=$1 order by attempt_no",
      [job.id],
    )
  ).rows;
  expect(rows.map((row) => row.result)).toEqual(["superseded", "superseded", "published"]);
  expect(rows[2].id).toBe(published[0].attemptId);
  expect(await claimExport(core, ticket)).toBeNull();
});
it("retries a classified outage at most twice, preserving the selected revision and registering every intent", async () => {
  const f = get(),
    { core, memory, storage } = f.stack.built;
  if (!storage) throw new Error("Private store unavailable");
  const previous = (
    await f.su.query("select id from app.personal_exports where owner_id=$1 and retired_at is null", [
      f.samId,
    ])
  ).rows[0];
  if (previous) await f.sam.request("POST", `/api/v1/me/exports/${previous.id}/cancel`, {});
  const { ticket, inspect, job } = await queueExport(f, ["tasks"]);
  const keys = new Set<string>();
  const unavailable = {
    ...storage,
    async put(key: string) {
      keys.add(key);
      throw Object.assign(new Error("Try later"), { name: "ServiceUnavailable" });
    },
  };
  for (const expected of ["queued", "queued", "failed"]) {
    expect(await buildExport(core, { storage: unavailable, memory }, ticket)).toBe(false);
    expect((await inspect()).status).toBe(expected);
  }
  expect(keys.size).toBe(3);
  expect(await buildExport(core, { storage, memory }, ticket)).toBe(false);
  const count = (
    await f.su.query(
      "select count(*)::int n from app.personal_export_tombstones t join app.personal_export_parts p on p.id=t.part_id where p.export_id=$1",
      [job.id],
    )
  ).rows[0]?.n;
  expect(count).toBe(3);
});
