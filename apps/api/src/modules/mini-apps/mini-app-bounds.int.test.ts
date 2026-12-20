import { randomUUID } from "node:crypto";
import {
  inspectionExample,
  miniAppLimits as limits,
  miniAppBytes,
  miniAppSample,
  sampleVisit,
} from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type SkillsStack, startSkillsStack } from "../../testing-skills";
import { compileMiniApp } from "./compile";
import { takeAppSlot } from "./slots";

let s: SkillsStack;
beforeAll(async () => {
  s = await startSkillsStack();
});
afterAll(async () => s?.stop());
it("measures a reviewed example and the complete largest accepted source on the installed worker", async () => {
  const { manifest, source } = inspectionExample;
  const time = performance.now();
  const sample = await compileMiniApp(Buffer.from(source), manifest);
  expect(sample.ok).toBe(true);
  if (!sample.ok) return;
  const measured = {
    source: miniAppBytes(source),
    manifest: miniAppBytes(JSON.stringify(manifest)),
    nodes: sample.value.view.length,
    compiled: miniAppBytes(JSON.stringify(sample.value)),
    sampleFrame: miniAppBytes(JSON.stringify(miniAppSample(0))),
    row: miniAppBytes(JSON.stringify(sampleVisit)),
    ms: Math.round(performance.now() - time),
  };
  const exact = Buffer.from("<section>" + "x".repeat(limits.sourceBytes - 19) + "</section>");
  expect(exact.length).toBe(limits.sourceBytes);
  const start = performance.now();
  const largest = await compileMiniApp(exact, manifest);
  expect(largest.ok).toBe(true);
  expect(await compileMiniApp(Buffer.concat([exact, Buffer.from(" ")]), manifest)).toEqual({
    ok: false,
    code: "too_large",
  });
  console.info(
    "Mini app compiler sample",
    measured,
    "maximum source ms",
    Math.round(performance.now() - start),
  );
});
it("reserves four simultaneous Redis leases, refunds only their own holder and charges every admitted start", async () => {
  const { pub } = s.stack.built.core.bus;
  const mount = randomUUID();
  const claim = () => takeAppSlot(pub, s.orgA, s.anaId, mount);
  const barrier = Promise.withResolvers<void>();
  const leases = await Promise.all(Array.from({ length: 4 }, () => claim()));
  expect(leases.every(Boolean)).toBe(true);
  const waiting = leases.map(async (release) => {
    await barrier.promise;
    await release?.();
  });
  expect(await claim()).toBeNull();
  const unrelated = await takeAppSlot(pub, s.orgB, s.leoId, mount);
  expect(unrelated).not.toBeNull();
  await unrelated?.();
  barrier.resolve();
  await Promise.all(waiting);
  for (let i = limits.calls; i < limits.startsPerMinute; i++) {
    const release = await claim();
    expect(release).not.toBeNull();
    await release?.();
  }
  expect(await claim()).toBeNull();
});
it("charges actual canonical document bytes, rolls back an overrun, and serializes the last row", async () => {
  const app = randomUUID(),
    collection = randomUUID();
  await s.su.query("insert into app.mini_apps(organization_id,id,created_by) values($1,$2,$3)", [
    s.orgA,
    app,
    s.anaId,
  ]);
  await s.su.query(
    "insert into app.mini_app_collections(organization_id,app_id,id,source,mode) values($1,$2,$3,'documents','personal')",
    [s.orgA, app, collection],
  );
  const body = JSON.stringify(sampleVisit);
  const bytes = miniAppBytes(body);
  const insert =
    "insert into app.mini_app_documents(organization_id,app_id,collection_id,author_id,body,bytes) select $1,$2,$3,$4,$5::jsonb,$6 from generate_series(1,$7::int)";
  const args = [s.orgA, app, collection, s.anaId, body, bytes];
  await s.su.query(insert, [...args, limits.rows - 1]);
  const { default: pg } = await import("pg");
  const second = new pg.Client(s.stack.db.superuserUrl);
  await second.connect();
  try {
    const attempts = await Promise.allSettled([
      s.su.query(insert, [...args, 1]),
      second.query(insert, [...args, 1]),
    ]);
    expect(attempts.map((a) => a.status).sort()).toEqual(["fulfilled", "rejected"]);
  } finally {
    await second.end();
  }
  const totals = await s.su.query("select live_rows,live_bytes from app.mini_app_usage where app_id=$1", [
    app,
  ]);
  expect(totals.rows).toEqual([{ live_rows: limits.rows, live_bytes: limits.rows * bytes }]);
  await expect(s.su.query(insert, [s.orgA, app, collection, s.anaId, body, 2, 1])).rejects.toThrow(
    /mini_app_row_invalid/,
  );
  console.info("Mini app quota sample", totals.rows[0]);
});
