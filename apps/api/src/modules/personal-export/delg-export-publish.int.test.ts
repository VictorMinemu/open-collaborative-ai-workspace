import { expect, it } from "vitest";
import { builtParts, queueExport } from "../../testing-exports";
import { makeNote, replaceNote, sharingFixture } from "../../testing-sharing";
import { buildExport } from "./worker";

const get = sharingFixture();
it("cannot publish after a lost lease or a change between storage verification and the final comparison", async () => {
  const f = get(),
    { core, storage, memory } = f.stack.built;
  if (!storage) throw new Error("No storage");
  const file = await makeNote(f.sam);
  const { ticket, job, inspect } = await queueExport(f);
  const committed = Promise.withResolvers<void>(),
    proceed = Promise.withResolvers<void>();
  const run = buildExport(
    core,
    {
      memory,
      storage: {
        ...storage,
        async put(key, body, type, signal) {
          await storage.put(key, body, type, signal);
          committed.resolve();
          await proceed.promise;
        },
      },
    },
    ticket,
  );
  await Promise.race([committed.promise, run]);
  try {
    expect((await inspect()).status).toBe("preparing");
    await replaceNote(f.sam, file.id, 1, "The newer version stays private.");
  } finally {
    proceed.resolve();
  }
  expect(await run).toBe(false);
  expect((await inspect()).status).toBe("changed");
  expect(await builtParts(f, job.id)).toEqual([]);
  expect((await f.su.query("select part_id from app.personal_export_tombstones")).rows).toHaveLength(1);
});
it("does not mark a corrupt private part as ready", async () => {
  const f = get(),
    { core, storage, memory } = f.stack.built;
  if (!storage) throw new Error("No storage");
  const { ticket, job, inspect } = await queueExport(f);
  const run = await buildExport(
    core,
    {
      memory,
      storage: {
        ...storage,
        async put(key, body, type, signal) {
          await storage.put(key, Buffer.alloc(body.length), type, signal);
        },
      },
    },
    ticket,
  );
  expect(run).toBe(false);
  expect((await inspect()).status).toBe("failed");
  expect(await builtParts(f, job.id)).toEqual([]);
  const row = (
    await f.su.query("select finished_at,result from app.personal_export_attempts where export_id=$1", [
      job.id,
    ])
  ).rows[0];
  expect(row.result).toBe("failed");
  expect(row.finished_at).toBeTruthy();
});
