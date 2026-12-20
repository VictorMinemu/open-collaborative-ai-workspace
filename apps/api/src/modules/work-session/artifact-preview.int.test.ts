import { SessionArtifactLink, SessionArtifactList } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { WEB_ORIGIN } from "../../testing";
import { completionFixture } from "../../testing-artifacts";
import type { DeviceReplicas } from "../../testing-device-replicas";
import * as artifacts from "../artifact";

let fixture: Awaited<ReturnType<typeof completionFixture>>;
beforeAll(async () => {
  fixture = await completionFixture();
}, 180000);
afterAll(async () => {
  await fixture?.f.close();
});

const endpoint = (id: string) => `/api/v1/work-sessions/${fixture.f.sessionId}/artifacts/${id}`;
async function preview(id: string, client = fixture.f.preview.client) {
  const issued = await client.request("POST", `${endpoint(id)}/links`, { action: "preview", version: 1 });
  expect(issued.status).toBe(200);
  const parsed = SessionArtifactLink.safeParse(issued.body);
  if (!parsed.success) throw Error("Missing preview");
  return parsed.data.url;
}
function get(
  url: string,
  headers: Record<string, string> = {},
  peer = false,
  client = fixture.f.preview.client,
) {
  const { stack } = fixture.f;
  const base = peer ? (stack as DeviceReplicas).peer.baseUrl : stack.baseUrl;
  return fetch(base + url, {
    headers: { origin: WEB_ORIGIN, cookie: client.cookieHeader, ...headers },
    redirect: "manual",
  });
}

it("gives a file viewer only an escaped, bounded derivative and rejects ranges", async () => {
  const body = `${"Report & review > checked.\n".repeat(320)}The undisclosed ending.`;
  const { artifactId } = await fixture.publish(Buffer.from(body));
  const url = await preview(artifactId);
  const result = await get(url, {}, true);
  expect(result.status).toBe(200);
  expect(result.headers.get("content-type")).toMatch(/^text\/plain; charset=utf-8$/i);
  expect(result.headers.get("cache-control")).toContain("no-store");
  expect(result.headers.get("referrer-policy")).toBe("no-referrer");
  expect(result.headers.get("x-content-type-options")).toBe("nosniff");
  expect(result.headers.get("content-security-policy")).toContain("sandbox");
  expect(result.headers.get("content-disposition")).toBe("inline");
  expect(result.headers.has("location")).toBe(false);
  const text = await result.text();
  expect(text).toContain("Report &amp; review &gt; checked.");
  expect(text).not.toContain("The undisclosed ending.");
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(4096);
  for (const range of ["bytes=0-", "bytes=-10", "bytes=4-12", "bytes=0-4,8-15"]) {
    const blocked = await get(url, { range });
    expect(blocked.status).toBe(416);
    expect((await blocked.arrayBuffer()).byteLength).toBe(0);
    expect(blocked.headers.has("content-range")).toBe(false);
  }
}, 30000);

const cached = { "if-none-match": "*", "if-modified-since": "Fri, 01 Jan 2100 00:00:00 GMT" };
async function blocked(response: Response) {
  expect(response.status).toBe(404);
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(response.headers.has("content-disposition")).toBe(false);
  expect(await response.text()).not.toMatch(/Report|derivative contents|token=|result\.md|sha256|candidate/);
}

it("summarizes small documents, preserves Unicode boundaries and never returns the complete source", async () => {
  for (const body of ["Just a few words.", "check & verify > ".repeat(4), "Report 🎨 — ".repeat(520)]) {
    const { artifactId } = await fixture.publish(Buffer.from(body));
    const url = await preview(artifactId);
    const first = await get(url),
      retry = await get(url, cached, true);
    expect(first.status).toBe(200);
    expect(retry.status).toBe(200);
    const text = await first.text();
    expect(text.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(4096);
    expect(text).not.toContain(body);
    if (Buffer.byteLength(body) > 40) expect(Buffer.byteLength(text)).toBeLessThan(Buffer.byteLength(body));
    expect(text).not.toContain("\uFFFD");
    expect(await retry.text()).toBe(text);
    await blocked(await get(url, {}, false, fixture.f.owner.client));
    await blocked(await get(`${url}&action=download`));
  }
}, 30000);

it("refuses corrupt bytes even on a cache retry or a range outside the altered section", async () => {
  const { f } = fixture;
  const body = Buffer.from("Report line.\n".repeat(700));
  const item = await fixture.publish(body);
  const key = `session-artifacts/candidate/${(await fixture.inspect(item.transferId)).candidate_id}`;
  const objects = f.storage!.objects();
  const existing = Buffer.from(await objects.rangeGet(key, body.length + 30));
  const url = await preview(item.artifactId);
  const download = SessionArtifactLink.parse(
    (
      await f.collaborator.client.request("POST", `${endpoint(item.artifactId)}/links`, {
        action: "download",
        version: 1,
      })
    ).body,
  ).url;
  expect(await (await get(url)).text()).toContain("Report");
  const changed = Buffer.from(existing);
  changed[changed.length - 1] = changed[changed.length - 1]! ^ 1;
  await objects.put(key, changed, "application/octet-stream");
  try {
    await blocked(await get(url, cached, true));
    await blocked(await get(download, { range: "bytes=0-2" }, false, f.collaborator.client));
  } finally {
    await objects.put(key, existing, "application/octet-stream");
  }
  expect((await get(url)).status).toBe(200);
  expect(
    (
      await f.preview.client.request("POST", `${endpoint(item.artifactId)}/links`, {
        action: "preview",
        version: 2,
      })
    ).status,
  ).toBe(404);
}, 30000);

it("drops a finished derivative before release and never revives that URL on a fresh grant", async () => {
  const { f } = fixture;
  const { artifactId } = await fixture.publish(Buffer.from("Report and derivative contents.\n".repeat(8)));
  const url = await preview(artifactId);
  expect((await get(url)).status).toBe(200);
  const root = `/api/v1/work-sessions/${f.sessionId}/artifacts`;
  const list = SessionArtifactList.parse((await f.owner.client.request("GET", root)).body);
  const share = list.items
    .find((a) => a.artifactId === artifactId)
    ?.shares?.find((s) => s.recipientId === f.preview.userId);
  if (!share) throw Error("Missing test share");
  const path = `${endpoint(artifactId)}/shares`;
  const change = { version: 1, shareId: share.shareId, expectedGeneration: share.generation };
  const render = artifacts.readSessionArtifactPreview;
  const pending = vi
    .spyOn(artifacts, "readSessionArtifactPreview")
    .mockImplementationOnce(async (...args) => {
      const bytes = await render(...args);
      expect((await f.remote!.request("DELETE", path, change)).status).toBe(200);
      return bytes;
    });
  try {
    await blocked(await get(url, cached));
    expect(pending).toHaveBeenCalledTimes(1);
  } finally {
    pending.mockRestore();
  }
  await blocked(await get(url, {}, true));
  expect(
    (await f.owner.client.request("POST", path, { ...change, recipientId: f.preview.userId })).status,
  ).toBe(200);
  await blocked(await get(url, cached, true));
  const next = await preview(artifactId);
  expect((await get(next)).status).toBe(200);
  expect((await get(next, { range: "bytes=0-4" })).status).toBe(416);
  const checks = await f.deps.core.db.withTenant(
    f.actor(),
    async (tx) =>
      (
        await tx.execute<{ result: string; metadata: unknown }>(sql`
    select result,metadata from app.audit_events where resource_id=${artifactId} and session_id=${f.sessionId}
    and actor_id=${f.preview.userId} and action='work_session.artifact_preview'`)
      ).rows,
  );
  expect(checks.some((e) => e.result === "success")).toBe(true);
  expect(checks.some((e) => e.result === "denied")).toBe(true);
  expect(JSON.stringify(checks)).not.toMatch(/Report|token|url|sha256|result\.md|candidate/i);
}, 30000);

it("rejects the same preview after link expiry, logout and expiration of the current viewer login", async () => {
  const { f } = fixture;
  const { artifactId } = await fixture.publish();
  const stale = await preview(artifactId);
  const setup = new pg.Client({ connectionString: f.stack.db.superuserUrl });
  await setup.connect();
  try {
    await setup.query(
      `update app.session_artifact_links set created_at=now()-interval '2 minutes',expires_at=now()-interval '1 minute'
      where artifact_id=$1 and recipient_id=$2`,
      [artifactId, f.preview.userId],
    );
    await blocked(await get(stale, cached));
    const alex = f.collaborator.client;
    const other = await preview(artifactId, alex);
    expect((await get(other, {}, true, alex)).status).toBe(200);
    expect((await alex.request("POST", "/api/auth/sign-out", {})).status).toBe(200);
    expect((await get(other, cached, false, alex)).status).toBe(401);
    const url = await preview(artifactId);
    expect((await get(url)).status).toBe(200);
    await setup.query("update auth.session set expires_at=now()-interval '1 second' where user_id=$1", [
      f.preview.userId,
    ]);
    expect((await get(url, cached, true)).status).toBe(401);
  } finally {
    await setup.end();
  }
}, 30000);
