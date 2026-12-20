import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { builtParts, queueExport } from "../../testing-exports";
import { type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { makeNote } from "../../testing-sharing";
import { startTestStorage, type TestStorage } from "../../testing-storage";
import { purgeExport, runExportSweep } from "./cleanup";
import type { ExportTicket } from "./lease";
import { ExportPart, partKey } from "./part-store";
import { buildExport } from "./worker";

type Boundary = "intent" | "put" | "acknowledged" | "published" | "removed";

/** Only the child created for this exact test may be stopped. Its private IPC
 * carries the isolated fixtures. Inherited services, output and .env are excluded. */
async function interrupt(
  f: SandboxStack,
  garage: TestStorage,
  ticket: ExportTicket,
  boundary: Boundary,
  target?: string,
) {
  const worker = fork(fileURLToPath(new URL("./delg-export-process.fixture.ts", import.meta.url)), {
    cwd: fileURLToPath(new URL("../../../", import.meta.url)),
    env: { NODE_ENV: "test" },
    execArgv: ["--import", "tsx"],
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const reached = Promise.withResolvers<unknown>();
  const exited = Promise.withResolvers<string | null>();
  worker.once("message", reached.resolve);
  worker.once("error", () => reached.resolve("worker unavailable"));
  worker.once("exit", (_, signal) => {
    reached.resolve("unexpected exit");
    exited.resolve(signal);
  });
  const timer = setTimeout(() => reached.resolve("timeout"), 75_000);
  try {
    worker.send({
      boundary,
      ticket,
      target,
      postgres: f.stack.db.appUrl,
      auth: f.stack.db.authUrl,
      redis: f.stack.redis.getConnectionUrl(),
      bucket: garage.env,
    });
    expect(await reached.promise).toBe(boundary);
  } finally {
    clearTimeout(timer);
    if (worker.pid && worker.exitCode === null && worker.signalCode === null) {
      worker.kill("SIGKILL");
      expect(await exited.promise).toBe("SIGKILL");
    }
  }
}

async function latest(f: SandboxStack, ticket: ExportTicket) {
  const [row] = (
    await f.su.query(
      `select p.organization_id as "organizationId",p.export_id as "exportId",p.generation_id as "generationId",
       p.attempt_id as "attemptId",p.id as "partId",p.part_no as "partNo",p.bytes,p.digest,
       p.written_at is not null as acknowledged
     from app.personal_export_parts p join app.personal_export_attempts a on p.attempt_id=a.id
     where p.export_id=$1 and p.generation_id=$2 order by a.attempt_no desc,p.part_no desc limit 1`,
      [ticket.exportId, ticket.generationId],
    )
  ).rows;
  if (!row) throw new Error("No durable export intent");
  const { acknowledged, ...raw } = row;
  return { part: ExportPart.parse(raw), acknowledged };
}

async function exercise(f: SandboxStack, garage: TestStorage) {
  const { core, storage: installed, memory } = f.stack.built;
  if (!installed) throw new Error("Expected a private Garage fixture");
  const storage = installed;
  await makeNote(f.sam);
  const registered: ExportPart[] = [];
  const first = await queueExport(f);
  async function abandon(request: typeof first, boundary: "intent" | "put" | "acknowledged") {
    await interrupt(f, garage, request.ticket, boundary);
    const { part, acknowledged } = await latest(f, request.ticket);
    registered.push(part);
    expect(acknowledged).toBe(boundary === "acknowledged");
    const object = await storage.head(partKey(part));
    if (boundary === "intent") expect(object).toBeNull();
    else expect(object?.size).toBe(part.bytes);
    expect((await request.inspect()).status).toBe("preparing");
    expect((await f.sam.request("POST", `${request.url}/receipt`, {})).status).not.toBe(200);
    // Expire only this dead worker's own lease. Recovery and requeue use
    // the production SQL and the actual database clock on a fresh connection.
    const expired = await f.su.query(
      "update app.personal_export_attempts set lease_until=clock_timestamp() where id=$1 and finished_at is null",
      [part.attemptId],
    );
    expect(expired.rowCount).toBe(1);
    await runExportSweep(core, storage);
    expect((await request.inspect()).status).toBe("queued");
    expect(
      (await f.su.query("select part_id from app.personal_export_tombstones where part_id=$1", [part.partId]))
        .rowCount,
    ).toBe(1);
    return part;
  }
  const late = await abandon(first, "intent");
  await abandon(first, "put");
  await interrupt(f, garage, first.ticket, "published");
  const published = ExportPart.parse((await builtParts(f, first.job.id))[0]);
  registered.push(published);
  expect((await first.inspect()).status).toBe("ready");
  expect(await buildExport(core, { storage, memory }, first.ticket)).toBe(false);
  // A delayed old PUT after a replacement has published cannot replace its
  // bytes or change which attempt supplies the archive.
  await storage.put(partKey(late), Buffer.from("Delayed write"), "application/octet-stream");
  expect(await storage.head(partKey(late))).not.toBeNull();
  expect(await builtParts(f, first.job.id)).toEqual([published]);
  expect((await first.cancel()).status).toBe("cancelled");
  await interrupt(f, garage, first.ticket, "removed", published.partId);
  expect(await storage.head(partKey(published))).toBeNull();
  const pending = await f.su.query(
    "select first_absent_at,absent_at from app.personal_export_tombstones where part_id=$1",
    [published.partId],
  );
  expect(pending.rows).toEqual([{ first_absent_at: null, absent_at: null }]);

  const next = await queueExport(f);
  await abandon(next, "acknowledged");
  expect(await buildExport(core, { storage, memory }, next.ticket)).toBe(true);
  const last = ExportPart.parse((await builtParts(f, next.job.id))[0]);
  registered.push(last);
  expect((await next.inspect()).status).toBe("ready");
  expect((await next.cancel()).status).toBe("cancelled");
  expect(new Set(registered.map(partKey)).size).toBe(5);

  for (const request of [first, next]) {
    for (let pass = 0; pass < 2; pass++) {
      await f.su.query(
        `update app.personal_export_tombstones t set verify_after=clock_timestamp(),retry_at=clock_timestamp()
         from app.personal_export_parts p where p.export_id=$1 and p.id=t.part_id and t.absent_at is null`,
        [request.job.id],
      );
      await purgeExport(core, storage, f.orgA, request.job.id);
    }
    expect(await purgeExport(core, storage, f.orgA, request.job.id)).toBe(0);
    expect((await request.inspect()).status).toBe("cancelled");
  }
  for (const part of registered) {
    expect(await storage.head(partKey(part))).toBeNull();
    const proof = await f.su.query(
      "select id from app.personal_export_tombstones where part_id=$1 and absent_at>first_absent_at and absent_at>=verify_after",
      [part.partId],
    );
    expect(proof.rowCount).toBe(1);
  }
}

it("survives abrupt child exits at the real intent, PUT, acknowledgment, publication and remove boundaries", async () => {
  const garage = await startTestStorage();
  try {
    const f = await startSandboxStack({ env: garage.env });
    try {
      await exercise(f, garage);
    } finally {
      await f.stop();
    }
  } finally {
    await garage.stop();
  }
}, 510_000);
