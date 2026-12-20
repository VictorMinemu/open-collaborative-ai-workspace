import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { WORK_SESSION_GRAINS as G, SessionArtifactLink, SessionArtifactList } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { buildApp } from "../../app";
import { redactAttributes, scrubString } from "../../telemetry/redact";
import { TestClient, WEB_ORIGIN } from "../../testing";
import { completionFixture } from "../../testing-artifacts";
import { eventually } from "../../testing-device";
import type { DeviceReplicas } from "../../testing-device-replicas";
import * as artifacts from "../artifact";
import { postWorkCard } from "../chat";

let fixture: Awaited<ReturnType<typeof completionFixture>>;
beforeAll(async () => {
  fixture = await completionFixture();
}, 180000);
afterAll(async () => {
  await fixture?.f.close();
});

async function link(
  artifactId: string,
  action: "preview" | "download" = "download",
  client = fixture.f.collaborator.client,
  origin?: { messageId: string; generation: string },
) {
  const request = await client.request(
    "POST",
    `/api/v1/work-sessions/${fixture.f.sessionId}/artifacts/${artifactId}/links`,
    { version: 1, action, ...(origin ? { origin } : {}) },
  );
  expect(request.status).toBe(200);
  const parsed = SessionArtifactLink.safeParse(request.body);
  if (!parsed.success) throw Error("Missing application link");
  return parsed.data.url;
}
function get(
  url: string,
  client: TestClient = fixture.f.collaborator.client,
  opts: {
    range?: string;
    peer?: boolean;
    method?: string;
    signal?: AbortSignal;
    headers?: Record<string, string>;
  } = {},
) {
  const { stack } = fixture.f;
  const base = opts.peer ? (stack as DeviceReplicas).peer.baseUrl : stack.baseUrl;
  return fetch(base + url, {
    method: opts.method ?? "GET",
    headers: {
      cookie: client.cookieHeader,
      origin: WEB_ORIGIN,
      ...(opts.range ? { range: opts.range } : {}),
      ...opts.headers,
    },
    redirect: "manual",
    signal: opts.signal ?? null,
  });
}
const digest = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

it("preserves the configured web origin on protected responses without authorizing other origins", async () => {
  const { artifactId } = await fixture.publish();
  for (const action of ["preview", "download"] as const) {
    const path = await link(artifactId, action);
    const allowed = await get(path);
    expect(allowed.status).toBe(200);
    const body = await allowed.arrayBuffer();
    expect(allowed.headers.get("cache-control")).toContain("no-store");
    expect(allowed.headers.get("content-length")).toBe(String(body.byteLength));
    expect(allowed.headers.get("access-control-allow-origin")).toBe(WEB_ORIGIN);
    expect(allowed.headers.get("access-control-allow-credentials")).toBe("true");
    expect(allowed.headers.get("access-control-expose-headers")).toMatch(/content-disposition/i);
    expect(allowed.headers.get("vary")).toMatch(/\borigin\b/i);
    const denied = await get(path, undefined, { headers: { origin: "https://other.invalid" } });
    await denied.arrayBuffer();
    expect(denied.headers.get("access-control-allow-origin")).toBeNull();
    expect(denied.headers.get("access-control-allow-credentials")).toBeNull();
    expect(denied.headers.get("access-control-expose-headers")).toBeNull();
  }
}, 30000);

it("delivers the authenticated original and one exact range through either replica", async () => {
  const bytes = Buffer.from("A checked result from the workspace.\n");
  const { artifactId } = await fixture.publish(bytes);
  const url = await link(artifactId);
  const response = await get(url, undefined, { peer: true });
  expect(response.status).toBe(200);
  expect(response.headers.get("location")).toBeNull();
  expect(response.headers.get("content-disposition")).toMatch(/^attachment;/);
  expect(response.headers.get("content-length")).toBe(String(bytes.length));
  expect(response.headers.get("content-type")).toBe("application/octet-stream");
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(digest(Buffer.from(await response.arrayBuffer()))).toBe(digest(bytes));
  const part = await get(url, undefined, { range: "bytes=3-7" });
  expect(part.status).toBe(206);
  expect(part.headers.get("content-range")).toBe(`bytes 3-7/${bytes.length}`);
  expect(part.headers.get("content-length")).toBe("5");
  expect(digest(Buffer.from(await part.arrayBuffer()))).toBe(digest(bytes.subarray(3, 8)));
}, 30000);

async function share(artifactId: string) {
  const { f } = fixture;
  const list = await f.owner.client.request("GET", `/api/v1/work-sessions/${f.sessionId}/artifacts`);
  const target = SessionArtifactList.parse(list.body).items.find((i) => i.artifactId === artifactId);
  const grant = target?.shares?.find((s) => s.recipientId === f.collaborator.userId);
  if (!grant || !target) throw Error("Missing test share");
  const endpoint = `/api/v1/work-sessions/${f.sessionId}/artifacts/${artifactId}/shares`;
  const body = { version: target.version, shareId: grant.shareId, expectedGeneration: grant.generation };
  return {
    revoke: async () => expect((await f.remote!.request("DELETE", endpoint, body)).status).toBe(200),
    regrant: async () =>
      expect(
        (await f.owner.client.request("POST", endpoint, { ...body, recipientId: grant.recipientId })).status,
      ).toBe(200),
  };
}
async function denied(res: Response, marker: string) {
  expect(res.status).toBe(404);
  expect(res.headers.get("location")).toBeNull();
  expect(res.headers.get("content-range")).toBeNull();
  expect(res.headers.get("cache-control")).toContain("no-store");
  const text = await res.text();
  expect(text.includes(marker)).toBe(false);
  expect(text).not.toMatch(/token=|result\.md|staging|candidate|sha256/i);
}

it("withholds a pending range after remote revocation, including after a regrant on the same URL", async () => {
  const { f } = fixture;
  const marker = "A private section of the file.";
  const { artifactId } = await fixture.publish(Buffer.from(marker));
  const url = await link(artifactId);
  const audience = await share(artifactId);
  const read = artifacts.readSessionArtifactPart;
  const paused = vi.spyOn(artifacts, "readSessionArtifactPart").mockImplementationOnce(async (...args) => {
    const content = await read(...args);
    await audience.revoke();
    return content;
  });
  try {
    await denied(await get(url, undefined, { range: "bytes=0-12" }), "A private");
    expect(paused).toHaveBeenCalledTimes(1);
  } finally {
    paused.mockRestore();
  }
  await denied(await get(url, undefined, { peer: true }), marker);
  await audience.regrant();
  await denied(await get(url), marker);
  const fresh = await get(await link(artifactId));
  expect(fresh.status).toBe(200);
  expect(await fresh.text()).toBe(marker);
  for (const client of [f.owner.client, f.preview.client, f.group.outsider.client]) {
    await denied(await get(url, client), marker);
  }
}, 30000);

it("refuses substituted viewers, unsupported methods and ranges without a storage URL", async () => {
  const { f } = fixture;
  const marker = "First section that should stay private.";
  const { artifactId } = await fixture.publish(Buffer.from(marker));
  const url = await link(artifactId);
  for (const client of [f.owner.client, f.preview.client, f.group.outsider.client]) {
    await denied(await get(url, client), marker);
  }
  expect((await get(url, new TestClient(f.stack.baseUrl))).status).toBe(401);
  const head = await get(url, undefined, { method: "HEAD" });
  expect(head.status).toBe(404);
  expect((await head.arrayBuffer()).byteLength).toBe(0);
  for (const range of [
    "bytes=100-",
    "bytes=2-1",
    "bytes=1-2,5-6",
    "bytes=-0",
    "bytes=0-9007199254740992",
    "bytes=--",
    "offset=1-2",
  ]) {
    const rejected = await get(url, undefined, { range });
    expect(rejected.status).toBe(416);
    expect((await rejected.arrayBuffer()).byteLength).toBe(0);
  }
  expect((await get(url, undefined, { range: "bytes=1-2", headers: { "if-range": "unknown" } })).status).toBe(
    416,
  );
  const suffix = await get(url, undefined, { range: "bytes=-5" });
  expect(await suffix.text()).toBe(marker.slice(-5));
  await denied(await get(`${url}&action=preview`), marker);
  await denied(await get(`${url}&token=extra`), marker);
  const { client } = f.collaborator;
  const access = await f.admin.request("POST", "/api/v1/permission-rules", {
    subjectKind: "user",
    subjectId: f.collaborator.userId,
    permission: G.FILES_DOWNLOAD,
    effect: "deny",
  });
  expect(access.status).toBe(200);
  try {
    await denied(await get(url, client), marker);
    await denied(await get(url, client, { peer: true, range: "bytes=0-" }), marker);
  } finally {
    await f.revoke(String(access.body?.id));
  }
}, 30000);

async function audits(artifactId: string, action = "work_session.artifact_download") {
  const { f } = fixture;
  return f.deps.core.db.withTenant(
    f.actor(),
    async (tx) =>
      (
        await tx.execute<{
          actor_id: string;
          device_id: string;
          session_id: string;
          result: string;
          metadata: { outcome: string };
          recorded: boolean;
        }>(sql`
   select actor_id,device_id,session_id,result,metadata,(organization_id=${f.group.organizationId} and actor_id=user_id and occurred_at<=clock_timestamp()) as recorded
     from app.audit_events where resource_id=${artifactId} and action=${action}`)
      ).rows,
  );
}
it.each(["", "x", "A longer document."])(
  "checks final save authority without another read or completion for %j",
  async (contents) => {
    const { f } = fixture;
    const viewer = f.actor(f.collaborator);
    const { core } = f.deps;
    const topic = `user:${viewer.userId}`;
    const before = await core.db.withTenant(viewer, (tx) => core.realtime.lastSeq(tx, topic));
    const { artifactId } = await fixture.publish(Buffer.from(contents));
    const url = await link(artifactId);
    const check = url.replace("/redeem?", "/validate?");
    const response = await get(url);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(contents);
    const read = vi.spyOn(artifacts, "readSessionArtifactPart");
    try {
      const validated = await get(check, undefined, { peer: true });
      expect(validated.status).toBe(204);
      expect(validated.headers.get("cache-control")).toContain("no-store");
      expect(validated.body).toBeNull();
      expect(read).not.toHaveBeenCalled();
      expect(await audits(artifactId, "work_session.artifact_validate")).toMatchObject([
        { result: "success", metadata: { outcome: "validated" } },
      ]);
      await denied(await get(check, f.group.outsider.client), "Private content");
      await denied(await get(check, f.owner.client), "Private content");
      expect((await get(check, new TestClient(f.stack.baseUrl))).status).toBe(401);
      await denied(await get(check, undefined, { range: "bytes=0-0" }), "Private content");
      const audience = await share(artifactId);
      await audience.revoke();
      await denied(await get(check), "Private content");
      await audience.regrant();
      await denied(await get(check), "Private content");
      expect(read).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
    }
    await eventually(async () => (await audits(artifactId)).length === 1);
    const replay = await core.realtime.replay(viewer, topic, before);
    expect(replay.events.filter((event) => event.type === "file.downloaded").map((e) => e.data)).toEqual([
      { type: "file.downloaded", fileId: artifactId, sessionId: f.sessionId, userId: viewer.userId },
    ]);
  },
  30000,
);

it("does not validate preview links for a native save", async () => {
  const { artifactId } = await fixture.publish();
  const url = await link(artifactId, "preview");
  await denied(await get(url.replace("/redeem?", "/validate?")), "Summary");
}, 30000);

it("records one private completion event and separate partial and refusal outcomes without data", async () => {
  const { f } = fixture;
  const viewer = f.actor(f.collaborator),
    { core } = f.deps;
  const topic = `user:${viewer.userId}`;
  const before = await core.db.withTenant(viewer, (tx) => core.realtime.lastSeq(tx, topic));
  const { artifactId } = await fixture.publish();
  const url = await link(artifactId);
  for (const range of ["bytes=0-4", "bytes=4-1", undefined]) {
    const response = await get(url, undefined, range ? { range } : {});
    expect(response.status).toBe(range === "bytes=0-4" ? 206 : range ? 416 : 200);
    await response.arrayBuffer();
  }
  await eventually(async () => (await audits(artifactId)).length === 3);
  const entries = await audits(artifactId);
  for (const entry of entries)
    expect(entry).toMatchObject({
      actor_id: viewer.userId,
      device_id: f.group.deviceId,
      session_id: f.sessionId,
      recorded: true,
    });
  expect(entries.map((e) => e.metadata.outcome).sort()).toEqual(["denied", "partial", "success"]);
  expect(entries.find((e) => e.metadata.outcome === "denied")?.result).toBe("denied");
  expect(JSON.stringify(entries)).not.toMatch(/token|result\.md|candidate|path|url|sha256|Summary/i);
  const replay = await core.realtime.replay(viewer, topic, before);
  expect(replay.events.filter((e) => e.type === "file.downloaded").map((e) => e.data)).toEqual([
    { type: "file.downloaded", fileId: artifactId, sessionId: f.sessionId, userId: viewer.userId },
  ]);
}, 30000);

it("stops after exactly the first released chunk when the next read crosses revocation", async () => {
  const bytes = Buffer.from("Report line with a checked value.\n".repeat(9000));
  const { artifactId } = await fixture.publish(bytes);
  const url = await link(artifactId),
    audience = await share(artifactId);
  const first = artifacts.ARTIFACT_CHUNK_BYTES;
  expect(bytes.length).toBeGreaterThan(first);
  const paused = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  const read = artifacts.readSessionArtifactPart;
  const observe = vi.spyOn(artifacts, "readSessionArtifactPart").mockImplementation(async (...args) => {
    const data = await read(...args);
    if (args[2] === first) {
      paused.resolve();
      await resume.promise;
    }
    return data;
  });
  try {
    const response = await get(url);
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    let count = 0;
    const hash = createHash("sha256");
    while (count < first) {
      const part = await reader.read();
      if (part.done) throw Error("Interrupted before the expected chunk");
      count += part.value.length;
      hash.update(part.value);
    }
    expect(count).toBe(first);
    expect(hash.digest("hex")).toBe(digest(bytes.subarray(0, first)));
    await paused.promise;
    await audience.revoke();
    resume.resolve();
    await expect(reader.read()).rejects.toThrow();
    await eventually(async () => (await audits(artifactId)).some((e) => e.metadata.outcome === "aborted"));
    expect((await audits(artifactId)).map((e) => e.metadata.outcome)).toEqual(["aborted"]);
  } finally {
    resume.resolve();
    observe.mockRestore();
  }
}, 45000);

it("rechecks the result notice after storage returns, independently of the file grant", async () => {
  const { f } = fixture;
  const owner = f.owner.client,
    alex = f.collaborator;
  const channel = await owner.request("POST", "/api/v1/channels", {
    name: randomUUID(),
    visibility: "private",
  });
  const conversationId = String(channel.body?.id);
  const path = `/api/v1/channels/${conversationId}/members`;
  const add = () => owner.request("POST", path, { kind: "user", id: alex.userId });
  expect((await add()).status).toBe(200);
  const marker = "Private result saved for a channel.";
  const { artifactId } = await fixture.publish(Buffer.from(marker));
  const notice = await f.deps.core.db.withTenant(f.actor(), (tx) =>
    postWorkCard(f.deps.core, tx, {
      kind: "result",
      artifactId,
      artifactVersion: 1,
      sessionId: f.sessionId,
      operationId: randomUUID(),
      source: { kind: "channel", conversationId },
    }),
  );
  const ref = { messageId: notice.messageId, generation: notice.generation };
  const url = await link(artifactId, "download", alex.client, ref);
  const validate = url.replace("/redeem?", "/validate?");
  expect((await get(validate)).status).toBe(204);
  const read = artifacts.readSessionArtifactPart;
  const pause = vi.spyOn(artifacts, "readSessionArtifactPart").mockImplementationOnce(async (...args) => {
    const bytes = await read(...args);
    expect((await owner.request("DELETE", `${path}/user/${alex.userId}`)).status).toBe(200);
    return bytes;
  });
  try {
    await denied(await get(url), marker);
    expect(pause).toHaveBeenCalledTimes(1);
  } finally {
    pause.mockRestore();
  }
  await denied(await get(validate), marker);
  expect((await add()).status).toBe(200);
  await denied(await get(url, undefined, { peer: true }), marker);
  await denied(await get(validate, undefined, { peer: true }), marker);
  const renewed = await get(await link(artifactId, "download", alex.client, ref));
  expect(await renewed.text()).toBe(marker);
}, 30000);

it.each(["redeem", "validate"])(
  "strips %s queries from request logs, diagnostic bodies, traces and forwarded failures",
  async (operation) => {
    const { f } = fixture;
    const { artifactId } = await fixture.publish();
    const url = (await link(artifactId)).replace("/redeem?", `/${operation}?`);
    const query = url.split("?")[1]!;
    const token = query.split("=")[1]!;
    const lines: string[] = [];
    const logged = await buildApp(
      { ...f.stack.env, LOG_LEVEL: "info" },
      {
        logger: true,
        logStream: {
          write(line: string) {
            lines.push(line);
          },
        },
        secretStore: f.deps.core.secretStore,
      },
    );
    const route = `/api/v1/work-artifacts/${operation}`;
    try {
      await logged.app.ready();
      for (const request of [url, `${url}&token=bad`, `${url}!`, `${url}&action=preview`]) {
        const forwarded = await logged.app.inject({
          method: "GET",
          url: request,
          headers: {
            cookie: f.preview.client.cookieHeader,
            origin: WEB_ORIGIN,
            "x-forwarded-for": "127.0.0.1",
            "x-forwarded-proto": "https",
          },
        });
        expect(forwarded.statusCode).toBe(404);
        expect(forwarded.body.includes(token)).toBe(false);
        expect(JSON.stringify(forwarded.headers).includes(token)).toBe(false);
        const exported = redactAttributes({
          "url.full": request,
          "url.query": query,
          "http.target": request,
          "http.route": route,
          "url.path": request,
          "exception.message": `GET ${request} denied`,
        });
        expect(JSON.stringify(exported).includes(token)).toBe(false);
        expect(exported["url.path"]).toBe(route);
        expect(scrubString(`Route GET:${request} not found`).includes(token)).toBe(false);
      }
    } finally {
      await logged.close();
    }
    expect(lines.some((line) => line.includes(route))).toBe(true);
    expect(lines.some((line) => line.includes(token))).toBe(false);
    // The shipped proxy forwards the API request and has no URI access log or redirect.
    const proxy = readFileSync(new URL("../../../../../infra/caddy/Caddyfile", import.meta.url), "utf8");
    expect(proxy).toMatch(/@api path \/api\/\*[^\n]*\n\s*handle @api \{\s*reverse_proxy api:4000\s*\}/);
    expect(proxy).not.toMatch(/^\s*log\b/m);
  },
  30000,
);
