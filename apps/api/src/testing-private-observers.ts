import { randomUUID } from "node:crypto";
import { GetObjectCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";
import { expect } from "vitest";
import { s3Client } from "./modules/artifact";
import { WEB_ORIGIN } from "./testing";
import type { GrowthWorld } from "./testing-memory-growth";
import { ok } from "./testing-sandbox";
import { searchCall, searchTurn } from "./testing-search";
import { TEST_BUCKET } from "./testing-storage";

/** Both API instances use the same throwaway database, Redis and synthetic first-party login. */
export async function inspectPrivateTurn(s: GrowthWorld, url: string, input: string) {
  const call = (suffix: string, data?: object) =>
    fetch(url + "/api/v1/me/incognito" + suffix, {
      method: data ? "POST" : "GET",
      redirect: "error",
      headers: {
        cookie: s.ana.cookieHeader,
        origin: WEB_ORIGIN,
        ...(data ? { "content-type": "application/json" } : {}),
      },
      ...(data ? { body: JSON.stringify(data) } : {}),
    });
  const offer = await call("");
  expect(offer.status).toBe(200);
  const { reviewId } = (await offer.json()) as { reviewId: string };
  const open = await call("/open", { reviewId });
  expect(open.status).toBe(201);
  const { leaseId } = (await open.json()) as { leaseId: string };
  const response = await call("/turn", {
    leaseId,
    requestId: randomUUID(),
    dialogue: [{ role: "user", text: input }],
  });
  expect(response.status).toBe(200);
  const output = (await response.text())
    .trim()
    .split("\n")
    .map((s) => JSON.parse(s) as { type: string; text?: string })
    .filter((row) => row.type === "delta")
    .map((row) => row.text)
    .join("");
  expect((await call("/end", { leaseId })).status).toBe(200);
  return { leaseId, output };
}

/** Trigger each existing observer on ordinary, permitted data. No private
 * reference or text is ever passed to a worker as input for this check. */
export async function runObservers(s: GrowthWorld) {
  const { core } = s.stack.built;
  const owner = { organizationId: s.orgA, userId: s.anaId };
  const turn = await searchTurn(s, { tools: ["ocw_ask"] });
  const path = "/turns/" + turn.eventId + "/activity";
  const item = { agentId: turn.agentId, tool: "ocw_ask", toolCallId: randomUUID() };
  await ok(searchCall(s, path, { ...item, phase: "start" }));
  await ok(searchCall(s, path, { ...item, phase: "end", durationMs: 80, outcome: "ok" }));
  const activity = await s.su.query("select steps from app.bot_turn_activity where event_id=$1", [
    turn.eventId,
  ]);
  expect(activity.rows[0].steps).toHaveLength(1);
  await s.su.query(
    "insert into app.person_preferences(organization_id,user_id,digest_time,digest_enabled) values ($1,$2,'00:00',true) on conflict (organization_id,user_id) do update set digest_enabled=true,digest_time='00:00',last_digest_on=null",
    [s.orgA, s.anaId],
  );
  const title = "Review the weekly plan";
  await core.db.withTenant(owner, async (tx) => {
    const n = await core.notices!.write(tx, {
      userId: s.anaId,
      kind: "agent.notice",
      agentId: s.nova,
      title,
    });
    expect(n?.silent).toBe(true);
    for (const job of ["notice.digest", "background.tick", "automation.tick"] as const)
      await core.jobs.sendInTx(tx, job, {});
  });
  for (const job of ["notice.digest", "background.tick", "automation.tick"] as const)
    expect(await core.jobs.drain(job)).toBeGreaterThan(0);
  const digest = await ok(s.ana.request("GET", "/api/v1/me/notices"));
  expect(JSON.stringify(digest).includes("digest.daily")).toBe(true);
  expect(JSON.stringify(digest).includes(title)).toBe(true);
  const frames = [];
  for (const topic of ["user:" + s.anaId, "conv:" + s.conv.dm]) {
    const chunk = await core.realtime.replay(owner, topic, 0);
    expect(chunk.truncated).toBe(false);
    expect(chunk.events.length).toBeGreaterThan(0);
    frames.push(...chunk.events);
  }
  expect(frames.some((row) => row.type === "notice.created")).toBe(true);
  return { observed: frames.length, frames, digest };
}

/** Read every object from the per-test Garage bucket, including orphans,
 * and return only numeric and boolean checks. */
export async function checkObjects(s: GrowthWorld, needles: string[]) {
  const storage = s.storage;
  if (!storage) throw new Error("Expected isolated test storage");
  const client = s3Client(storage.endpoint, "garage", {
    accessKeyId: storage.env.OCW_S3_ACCESS_KEY_ID!,
    secretAccessKey: storage.env.OCW_S3_SECRET_ACCESS_KEY!,
  });
  try {
    const list = await client.send(new ListObjectsV2Command({ Bucket: TEST_BUCKET }));
    if (list.IsTruncated || !list.Contents) throw new Error("Incomplete storage listing");
    const result = { ordinary: false, private: false, count: 0 };
    for (const object of list.Contents) {
      if (!object.Key || !object.Size || object.Size > 4 * 1024 * 1024)
        throw new Error("Unexpected synthetic object");
      const row = await client.send(new GetObjectCommand({ Bucket: TEST_BUCKET, Key: object.Key }));
      if (!row.Body) throw new Error("Unreadable synthetic object");
      const data = Buffer.from(await row.Body.transformToByteArray());
      result.count++;
      result.ordinary ||= data.includes("Quarterly saved notebook");
      result.private ||= needles.some((v) => object.Key?.includes(v) || data.includes(v));
    }
    return result;
  } finally {
    client.destroy();
  }
}
