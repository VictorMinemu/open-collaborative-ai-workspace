import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { canonicalJson, FolderCallClaim, FolderResultGrant, FolderTransferStatus } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../app";
import { sha256Hex } from "../../lib/crypto";
import { TEST_SETUP_TOKEN, TestClient } from "../../testing";
import { eventually, FakeDevice, registerTestDevice, rotateTestDevice } from "../../testing-device";
import { pairSignedDevice } from "../../testing-device-grant";
import { type DeviceReplicas, startDeviceReplicas } from "../../testing-device-replicas";
import { moveToNewOrganization } from "../../testing-dictation";
import { sessionTransferOrigin } from "../../testing-session-transfer";
import { startTestStorage, type TestStorage, uploadAttachment } from "../../testing-storage";
import { connectWithProject, invite, pairDevice, startSession } from "../../testing-workzone";
import { attachmentKey } from "../artifact";
import * as deviceRoutes from "../device";
import { createTokenService } from "../identity/jwt";
import { queueFolderCall } from "../local-folders/commands";
import { transportStack } from "../local-folders/folder-fixture";
import { pendingReturn } from "../local-folders/testing-retention";
import { registerRoot } from "../local-folders/testing-stop";
import { folderObjectKey } from "../local-folders/transfers";
import { insertTransfer } from "../work-session/bot-files";

let stack: DeviceReplicas;
let garage: TestStorage;
let db: pg.Client;
let owner: TestClient;
const messages: string[] = [];
const digestHeader = "x-ocw-skill-bundle-sha256";
type Gate = (perms: Parameters<typeof deviceRoutes.deviceJwtOnly>[1]) => Promise<void>;
let afterAdmission: Gate | undefined;

function observeAdmission() {
  const guard = deviceRoutes.deviceJwtOnly;
  return vi.spyOn(deviceRoutes, "deviceJwtOnly").mockImplementation((core, perms) => {
    const check = guard(core, perms);
    return async (req, reply) => {
      const result = await check(req, reply);
      if (req.device && req.url.startsWith("/api/v1/runtime/")) await afterAdmission?.(perms);
      return result;
    };
  });
}

function installFixtures() {
  beforeAll(async () => {
    messages.length = 0;
    // Decorate the real guard before registering routes. Only a successful
    // admission can reach the test gate. The peer has an independent pool.
    const hook = observeAdmission();
    try {
      garage = await startTestStorage();
      stack = await startDeviceReplicas({
        env: {
          ...garage.env,
          OCW_MODEL_PROVIDER: "mock",
          OCW_ACCEPT_LEGACY_DEVICE_TOKEN: "false",
          LOG_LEVEL: "info",
        },
        logStream: { write: (line) => void messages.push(line) },
      });
    } finally {
      hook.mockRestore();
    }
    db = new pg.Client({ connectionString: stack.db.superuserUrl });
    await db.connect();
    owner = new TestClient(stack.baseUrl);
    expect(
      (
        await owner.request("POST", "/api/v1/setup", {
          token: TEST_SETUP_TOKEN,
          name: "Project owner",
          email: "project-owner@example.test",
          password: "transport-fixture-password",
          orgName: "Project devices",
        })
      ).status,
    ).toBe(200);
  }, 180_000);

  afterAll(async () => {
    try {
      await db?.end();
    } finally {
      try {
        await stack?.stop();
      } finally {
        await garage?.stop();
      }
    }
  });
}

async function session() {
  const id = randomUUID();
  const paired = await pairDevice(stack, owner, "Bundle reader");
  const { device, projectId } = await connectWithProject(stack, owner, paired.token, {
    localId: `lp_${id}`,
    name: `Workspace ${id}`,
  });
  let sessionId: string;
  try {
    sessionId = await startSession(owner, device, projectId);
  } finally {
    await device.close();
  }
  const access = await FakeDevice.exchange(stack.baseUrl, paired.token);
  const claims = await stack.built.core.identity.verifyDeviceAccessToken(access);
  if (!claims || !("keyId" in claims) || claims.deviceId !== paired.deviceId)
    throw new Error("Signed fixture unavailable");
  const content = `transport-prompt-marker-${id}`;
  const bytes = Buffer.from(content);
  const digest = sha256Hex(content);
  const key = `transport-private-path/${id}`;
  const storage = stack.built.storage;
  if (!storage) throw new Error("Missing fixture storage");
  await storage.put(key, bytes, "application/zip");
  await db.query(
    "insert into app.skill_bundles(id,organization_id,sha256,object_key,version_ids,bytes) values ($1,$2,$3,$4,'{}',$5)",
    [id, claims.organizationId, digest, key, bytes.length],
  );
  const link = await db.query(
    "update app.work_sessions set skill_bundle_id=$2 where id=$1 and device_id=$3",
    [sessionId, id, paired.deviceId],
  );
  expect(link.rowCount).toBe(1);
  const url = `/api/v1/runtime/skills/${id}`;
  const headers = { authorization: `Bearer ${access}` };
  const read = () => fetch(stack.baseUrl + url, { headers });
  const live = await read();
  expect(live.status).toBe(200);
  expect(live.headers.get(digestHeader) === digest).toBe(true);
  expect(Buffer.from(await live.arrayBuffer()).equals(bytes)).toBe(true);
  const identity = await db.query("select owner_user_id from app.devices where id=$1", [paired.deviceId]);
  return {
    ownerId: identity.rows[0].owner_user_id as string,
    organizationId: claims.organizationId,
    read,
    headers,
    url,
    storage,
    key,
    bytes,
    access,
    digest,
    handle: paired.token,
    sessionId,
    deviceId: paired.deviceId,
  };
}

type Change = "rotate" | "revoke" | "replace" | "permission" | "unlink";
// Bound every group to five real enrollment decisions per owner.
for (const phase of ["admission", "read"] as const) {
  describe(`authority loss at ${phase}`, () => {
    installFixtures();
    const changes: Change[] =
      phase === "admission" ? ["revoke", "replace", "rotate"] : ["revoke", "replace", "permission", "unlink"];
    it.each(changes)(
      "withholds a previously readable bundle after %s",
      async (change) => {
        const fixture = await session();
        const release = Promise.withResolvers<void>();
        let waiting = false;
        let retrieved = false;
        let deny = false;
        const hold = async () => {
          waiting = true;
          await release.promise;
        };
        afterAdmission = async (perms) => {
          if (change === "permission") {
            const decide = perms.decide.bind(perms);
            vi.spyOn(perms, "decide").mockImplementation(async (...args) =>
              deny && args[2] === "device.link" ? { allowed: false } : decide(...args),
            );
          }
          if (phase === "admission") await hold();
        };
        const original = fixture.storage.rangeGet.bind(fixture.storage);
        vi.spyOn(fixture.storage, "rangeGet").mockImplementation(async (...args) => {
          const bytes = await original(...args);
          if (args[0] === fixture.key) {
            retrieved = true;
            if (phase === "read") await hold();
          }
          return bytes;
        });
        const pending = fixture.read();
        try {
          try {
            await eventually(async () => waiting);
            const peer = stack.clientOnPeer(owner);
            if (change === "revoke") {
              const removed = await peer.request("DELETE", `/api/v1/devices/${fixture.deviceId}`);
              expect(removed.status).toBe(200);
            } else if (change === "rotate") {
              const fresh = await withdraw(fixture, "rotate");
              expect(!!fresh).toBe(true);
            } else if (change === "replace") {
              const replacement = await pairSignedDevice({ ...stack, ...stack.peer }, peer, {
                intent: "replace_lost_key",
                deviceId: fixture.deviceId,
              });
              expect(replacement.claims.generation).toBe(2);
            } else if (change === "permission") {
              deny = true;
            } else {
              const result = await db.query("update app.work_sessions set skill_bundle_id=null where id=$1", [
                fixture.sessionId,
              ]);
              expect(result.rowCount).toBe(1);
            }
          } finally {
            release.resolve();
          }
          const response = await pending;
          expect(response.status).toBe(change === "unlink" ? 404 : 401);
          expect(response.headers.has(digestHeader)).toBe(false);
          expect((await response.text()).includes(fixture.bytes.toString())).toBe(false);
          expect(retrieved).toBe(phase === "read");
        } finally {
          afterAdmission = undefined;
          vi.restoreAllMocks();
          await pending.catch(() => undefined);
        }
        if (change === "revoke" || change === "replace" || change === "rotate") {
          const restarted = await buildApp(stack.env, {
            secretStore: stack.built.core.secretStore,
            logger: false,
          });
          try {
            const result = await restarted.app.inject({
              method: "GET",
              url: fixture.url,
              headers: fixture.headers,
            });
            expect(result.statusCode).toBe(401);
            expect(result.headers[digestHeader] === undefined).toBe(true);
            expect(result.body.includes(fixture.bytes.toString())).toBe(false);
          } finally {
            await restarted.close();
          }
        }
        const diagnostics = messages.join("\n");
        for (const marker of [
          fixture.access,
          fixture.handle,
          fixture.key,
          fixture.digest,
          fixture.bytes.toString(),
        ]) {
          expect(diagnostics.includes(marker)).toBe(false);
        }
      },
      45_000,
    );
  });
}

type Fixture = Awaited<ReturnType<typeof session>>;
type Loss = "rotate" | "revoke" | "replace";

async function withdraw(t: { deviceId: string; handle: string }, kind: Loss) {
  const peer = stack.clientOnPeer(owner);
  const remote = { ...stack, ...stack.peer };
  if (kind === "revoke") {
    expect((await peer.request("DELETE", `/api/v1/devices/${t.deviceId}`)).status).toBe(200);
    return;
  }
  const fresh =
    kind === "rotate"
      ? await rotateTestDevice(remote, t.handle)
      : registerTestDevice(
          stack,
          await pairSignedDevice(remote, peer, { intent: "replace_lost_key", deviceId: t.deviceId }),
        );
  expect(fresh.deviceId === t.deviceId).toBe(true);
  return { handle: fresh.token, access: await FakeDevice.exchange(stack.baseUrl, fresh.token) };
}

async function makeFiles(t: Fixture) {
  const channels = await owner.request("GET", "/api/v1/channels");
  const conversationId = (channels.body!.channels as { id: string }[])[0]!.id;
  const { deviceId, organizationId, sessionId, bytes, digest } = t;
  const attachmentId = await uploadAttachment(owner, conversationId, {
    name: "sample.txt",
    type: "text/plain",
    bytes: new Uint8Array(bytes),
  });
  const { agentId, eventId } = await sessionTransferOrigin(db, owner, sessionId, conversationId, {
    files: [attachmentId],
  });
  const seed = async (upload: boolean) => {
    const id = randomUUID(),
      fileId = upload ? randomUUID() : attachmentId;
    const maxBytes = 64 * 1024;
    const path = "fixture.txt";
    await stack.built.core.db.withTenant({ organizationId, userId: null }, async (tx) => {
      await insertTransfer(tx, {
        id,
        organizationId,
        workSessionId: sessionId,
        agentId,
        eventId,
        deviceId,
        conversationId,
        direction: upload ? "from_device" : "to_device",
        attachmentId: fileId,
        maxBytes,
        limitSource: "organization",
        sizeBytes: upload ? null : bytes.length,
        sha256: upload ? null : digest,
        pathLength: path.length,
        expiresAt: new Date(Date.now() + 90_000).toISOString(),
      });
      if (upload)
        await stack.built.deviceHub.enqueue(tx, {
          id,
          deviceId,
          workSessionId: sessionId,
          kind: "session.file.read",
          payload: { path, maxBytes },
        });
      else
        await stack.built.deviceHub.enqueue(tx, {
          id,
          deviceId,
          workSessionId: sessionId,
          kind: "session.file.write",
          payload: { path, sizeBytes: bytes.length, sha256: digest, overwrite: false },
        });
    });
    const status = async () => {
      const row = await db.query(
        `select status,exists(select from app.attachments where id=$2) as published
       from app.bot_work_session_files where id=$1`,
        [id, fileId],
      );
      return row.rows[0] as { status: string; published: boolean };
    };
    const send = (token = t.access) =>
      fetch(`${stack.baseUrl}/api/v1/runtime/files/${id}`, {
        method: upload ? "PUT" : "GET",
        headers: {
          authorization: `Bearer ${token}`,
          ...(upload ? { "content-type": "application/octet-stream" } : {}),
        },
        ...(upload ? { body: new Uint8Array(bytes) } : {}),
      });
    return { send, status, key: attachmentKey(organizationId, conversationId, fileId, "original") };
  };
  const read = await seed(false);
  const current = await read.send();
  expect(current.status).toBe(200);
  expect(Buffer.from(await current.arrayBuffer()).equals(bytes)).toBe(true);
  await eventually(async () => (await read.status()).status === "streamed");
  const write = await seed(true);
  const successful = await write.send();
  expect(successful.status).toBe(200);
  await successful.body?.cancel();
  expect((await write.status()).published).toBe(true);
  return { download: await seed(false), upload: await seed(true) };
}

async function browser(t: Fixture) {
  const { organizationId, sessionId, ownerId } = t;
  const origin = "http://127.0.0.1:4301";
  const upload = async () => {
    const id = randomUUID();
    await db.query(
      `insert into app.work_browsers(work_session_id,organization_id,state,origin,upload_id,upload_user_id,upload_origin,upload_expires_at)
        values ($1,$2,'open',$3,$4,$5,$3,now()+interval '5 minutes')
        on conflict (work_session_id) do update set upload_id=excluded.upload_id,upload_user_id=excluded.upload_user_id,
          upload_origin=excluded.upload_origin,upload_expires_at=excluded.upload_expires_at`,
      [sessionId, organizationId, origin, id, ownerId],
    );
    return id;
  };
  const marker = randomUUID();
  const send = (path: string, token = t.access) =>
    fetch(`${stack.baseUrl}/api/v1/runtime/browser-signins/${path}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        sessionId,
        origin,
        changed: true,
        state: {
          cookies: [
            {
              name: "sample",
              value: marker,
              domain: "127.0.0.1",
              path: "/",
              expires: 2_000_000_000,
              httpOnly: true,
              secure: false,
              sameSite: "Lax",
            },
          ],
          origins: [],
        },
      }),
    });
  const prior = await upload();
  expect((await send(`uploads/${prior}`)).status).toBe(201);
  expect((await send(`uploads/${prior}`)).status).toBe(409);
  const { rows } = await db.query(
    "select id from app.work_browser_signins where user_id=$1 and site_key=$2",
    [ownerId, "127.0.0.1:4301"],
  );
  const signinId: string = rows[0].id;
  await db.query("update app.work_browsers set signin_id=$1,signin_user_id=$2 where work_session_id=$3", [
    signinId,
    ownerId,
    sessionId,
  ]);
  const reseal = (token = t.access) => send(`${signinId}/state`, token);
  const initial = await reseal();
  expect(initial.status).toBe(200);
  expect(((await initial.json()) as { saved: boolean }).saved === true).toBe(true);
  const id = await upload();
  const state = async () => {
    const result = await db.query(
      `select b.upload_id=$1 as pending,s.xmin::text as version,
      (select count(*)::int from app.audit_events where session_id=$2::text and action='work_browser.signin_saved') as saves
      from app.work_browsers b join app.work_browser_signins s on s.id=$3 where b.work_session_id=$2::uuid`,
      [id, sessionId, signinId],
    );
    return { ...result.rows[0], used: await stack.built.core.bus.pub.exists(`ocw:wb:upload-used:${id}`) };
  };
  return { upload: (token = t.access) => send(`uploads/${id}`, token), reseal, state, marker };
}

function barrier() {
  const release = Promise.withResolvers<void>();
  let waiting = 0;
  return {
    hold: async () => {
      waiting++;
      await release.promise;
    },
    ready: (count: number) => eventually(async () => waiting >= count, 6500),
    release: () => release.resolve(),
  };
}

async function noDisclosure(r: Response, bytes: Buffer) {
  expect(r.headers.get("content-type")?.startsWith("application/octet-stream") ?? false).toBe(false);
  expect(Buffer.from(await r.arrayBuffer()).includes(bytes)).toBe(false);
  expect(r.status).toBe(401);
}

for (const at of ["admission", "delivery"] as const) {
  describe(`files and sign-in at ${at}`, () => {
    installFixtures();
    it.each(["rotate", "replace", "revoke"] as const)(
      "refuses the obsolete requests after %s",
      async (change) => {
        const t = await session();
        const { upload, download } = await makeFiles(t);
        const state = await browser(t);
        const gate = barrier();
        const core = stack.built.core;
        const { storage } = t;
        const original = core.db.withTenant.bind(core.db);
        const stream = storage.stream.bind(storage);
        const put = storage.putStream.bind(storage);
        const before = await state.state();
        if (at === "admission") afterAdmission = gate.hold;
        // Both browser writes resolve the owner before their final transaction.
        vi.spyOn(core.db, "withTenant").mockImplementation(async (...args) => {
          if (args[0].userId === t.ownerId) await gate.hold();
          return original(...args);
        });
        if (at === "delivery") {
          vi.spyOn(storage, "stream").mockImplementation(async (...args) => {
            const body = await stream(...args);
            if (args[0] === download.key) await gate.hold();
            return body;
          });
          vi.spyOn(storage, "putStream").mockImplementation(async (...args) => {
            const result = await put(...args);
            if (args[0] === upload.key) await gate.hold();
            return result;
          });
        }
        const pending = [download.send(), upload.send(), state.upload(), state.reseal()];
        let fresh: Awaited<ReturnType<typeof withdraw>>;
        try {
          try {
            await gate.ready(4);
            fresh = await withdraw(t, change);
          } finally {
            gate.release();
            afterAdmission = undefined;
          }
          const replies = await Promise.all(pending);
          expect(replies.map((r) => r.status)).toEqual([401, 401, 401, 401]);
          for (const response of replies) await noDisclosure(response, t.bytes);
          for (const transfer of [download, upload]) {
            const row = await transfer.status();
            expect(row.status).toBe(at === "admission" ? "pending" : "streaming");
            if (transfer === upload) expect(row.published).toBe(false);
          }
          expect((await storage.head(upload.key)) === null).toBe(true);
          expect((await storage.head(download.key)) !== null).toBe(true);
          expect(await state.state()).toEqual(before);
        } finally {
          gate.release();
          await Promise.allSettled(pending);
          vi.restoreAllMocks();
        }
        if (fresh) {
          expect((await state.upload(fresh.access)).status).toBe(201);
          if (at === "admission") {
            // A new generation parks the old host's sessions. A fresh access token
            // alone cannot restore the session that owns the pending transfers.
            const status = async () => {
              const session = await db.query(
                "select status from app.work_sessions where id=$1 and device_id=$2 and organization_id=$3",
                [t.sessionId, t.deviceId, t.organizationId],
              );
              expect(session.rowCount).toBe(1);
              return session.rows[0].status;
            };
            expect(await status()).toBe("host_offline");
            const replacement = await FakeDevice.connect(stack.baseUrl, fresh.handle, [t.sessionId]);
            try {
              await eventually(async () => (await status()) === "idle");
              expect((await download.send(fresh.access)).status).toBe(200);
              expect((await upload.send(fresh.access)).status).toBe(200);
            } finally {
              await replacement.close();
            }
          }
        }
        const diagnostics = messages.join("\n");
        for (const value of [t.access, t.handle, t.bytes.toString(), state.marker, upload.key, download.key])
          expect(diagnostics.includes(value)).toBe(false);
      },
      45_000,
    );
  });
}

describe("disclosure boundaries", () => {
  installFixtures();
  it("stops an active download at the next chunk after rotation", async () => {
    const t = await session();
    const { download } = await makeFiles(t);
    const gate = barrier();
    const stream = t.storage.stream.bind(t.storage);
    vi.spyOn(t.storage, "stream").mockImplementation(async (...args) => {
      const body = await stream(...args);
      if (args[0] !== download.key) return body;
      return Readable.from(
        (async function* () {
          for await (const chunk of body) {
            yield chunk.subarray(0, 1);
            await gate.hold();
            yield chunk.subarray(1);
          }
        })(),
      );
    });
    let count = 0;
    try {
      const reply = await download.send();
      const reader = reply.body!.getReader();
      try {
        const first = await reader.read();
        count += first.value?.byteLength ?? 0;
        expect(count).toBe(1);
        await gate.ready(1);
        await withdraw(t, "rotate");
        gate.release();
        while (true) {
          const part = await reader.read().catch(() => null);
          if (!part || part.done) break;
          count += part.value.byteLength;
        }
      } finally {
        gate.release();
        await reader.cancel().catch(() => undefined);
      }
      expect(count).toBe(1);
      expect((await download.status()).status).toBe("streaming");
    } finally {
      gate.release();
      vi.restoreAllMocks();
    }
  });
  it("publishes a used marker only after the sign-in transaction commits", async () => {
    const t = await session();
    const state = await browser(t);
    const before = await state.state();
    const audit = stack.built.core.audit;
    const record = audit.record.bind(audit);
    const failed = vi.spyOn(audit, "record").mockImplementation(async (tx, event) => {
      if (event.action === "work_browser.signin_saved") throw new Error("Synthetic rollback");
      return record(tx, event);
    });
    try {
      expect((await state.upload()).status).toBe(500);
      expect(await state.state()).toEqual(before);
    } finally {
      failed.mockRestore();
    }
    expect((await state.upload()).status).toBe(201);
    expect((await state.upload()).status).toBe(409);
  });
  it("rejects unrelated credentials and a signed device of another organization before spending a claim", async () => {
    const t = await session();
    const { upload, download } = await makeFiles(t);
    const state = await browser(t);
    const before = await state.state();
    const caller = await pairSignedDevice(stack, owner);
    const identity = stack.built.core.identity;
    const claims = await identity.verifyDeviceAccessToken(t.access);
    if (!claims || !("keyId" in claims)) throw new Error("No signed fixture");
    const late = createTokenService({ auth: identity.auth, env: stack.env, now: () => Date.now() - 660_000 });
    const expired = await late.signDeviceToken(claims);
    const proxy = await identity.signModelProxyToken({
      use: "session",
      subject: t.sessionId,
      deviceId: t.deviceId,
      organizationId: t.organizationId,
      runtime: "claude-code",
    });
    const other = await invite(stack, owner, "other@example.test", "Other", "developer");
    await moveToNewOrganization(db, other.userId, "admin");
    const external = await pairDevice(stack, other.client, "Other device");
    const foreign = await FakeDevice.exchange(stack.baseUrl, external.token);
    const denied = [expired.token, caller.bootstrap, proxy.token, await owner.token()];
    for (const access of [...denied, foreign]) {
      for (const send of [download.send, upload.send, state.upload, state.reseal]) {
        const reply = await send(access);
        expect(reply.status).toBe(access === foreign ? 404 : 401);
        expect((await reply.text()).includes(state.marker)).toBe(false);
      }
    }
    expect((await upload.status()).status).toBe("pending");
    expect((await download.status()).status).toBe("pending");
    expect(await state.state()).toEqual(before);
    for (const marker of [...denied, foreign, state.marker])
      expect(messages.join("\n").includes(marker)).toBe(false);
  });
});
describe("stored bundle rotation", () => {
  installFixtures();
  it("withholds a retrieved skill bundle after a two-key rotation", async () => {
    const t = await session();
    const gate = barrier();
    const get = t.storage.rangeGet.bind(t.storage);
    vi.spyOn(t.storage, "rangeGet").mockImplementation(async (...args) => {
      const bytes = await get(...args);
      if (args[0] === t.key) await gate.hold();
      return bytes;
    });
    const pending = t.read();
    let token: string | undefined;
    try {
      await gate.ready(1);
      token = (await withdraw(t, "rotate"))?.access;
    } finally {
      gate.release();
      vi.restoreAllMocks();
      await pending.catch(() => undefined);
    }
    const result = await pending;
    expect(result.headers.has(digestHeader)).toBe(false);
    await noDisclosure(result, t.bytes);
    const live = await fetch(stack.baseUrl + t.url, { headers: { authorization: `Bearer ${token}` } });
    expect(live.status).toBe(200);
    expect(Buffer.from(await live.arrayBuffer()).equals(t.bytes)).toBe(true);
  });
});

type Folders = Awaited<ReturnType<typeof transportStack>>;
type Preparation = Awaited<ReturnType<Folders["reserve"]>>;

async function folderTransfer(
  f: Folders,
  op: string,
  generation: Preparation["generation"],
  upload: boolean,
) {
  const route = `transfers/${op}`;
  const answer = await (upload ? f.post : f.server)(route + "/prepare", { generation });
  expect(answer.status).toBe(200);
  const { transfer } = FolderTransferStatus.parse(await answer.json());
  const key = folderObjectKey(f.organizationId, transfer.objectId);
  const send = () =>
    fetch(`${f.stack.baseUrl}/api/v1/runtime/local-folders/${route}`, {
      method: upload ? "PUT" : "GET",
      headers: {
        ...f.headers(!upload),
        "x-ocw-folder-claim": transfer.claimId,
        "x-ocw-folder-digest": sha256Hex(canonicalJson(transfer)),
        ...(upload ? { "content-type": "application/octet-stream" } : {}),
      },
      ...(upload ? { body: new Uint8Array(f.data) } : {}),
    });
  const published = async () => {
    const r = await f.seed.query(
      "select completed_at is not null as done from app.local_folder_transfers where id=$1",
      [transfer.claimId],
    );
    return r.rows[0]?.done === true;
  };
  return { key, send, published };
}

describe("folder object handoff", () => {
  it.each(["rotate", "replace", "revoke"] as const)(
    "denies both directions when %s commits during storage I/O",
    async (kind) => {
      const f = await transportStack();
      const gate = barrier();
      const requests: Promise<Response>[] = [];
      try {
        const storage = f.services.storage!;
        await f.addPayer();
        const start = async () => f.authorize(f.selection({ folderId: (await registerRoot(f)).folderId }));
        const live = await f.dispatch(await start());
        const ok = await f.stream(true, live.stage.operationId, live.generation);
        await eventually(
          async () =>
            !!(
              await f.seed.query("select completed_at from app.local_folder_transfers where id=$1", [
                ok.claimId,
              ])
            ).rows[0]?.completed_at,
        );
        const snapshot = await f.dispatch(await start());
        const draft = await f.reserve(await start());
        expect((await f.post(draft.route + "frozen", draft.proof)).status).toBe(200);
        const download = await folderTransfer(f, snapshot.stage.operationId, snapshot.generation, false);
        const upload = await folderTransfer(f, draft.cmd.operationId, draft.generation, true);
        const stream = storage.stream.bind(storage),
          put = storage.putStream.bind(storage);
        vi.spyOn(storage, "stream").mockImplementation(async (...args) => {
          const source = await stream(...args);
          if (args[0] === download.key) await gate.hold();
          return source;
        });
        vi.spyOn(storage, "putStream").mockImplementation(async (...args) => {
          const stored = await put(...args);
          if (args[0] === upload.key) await gate.hold();
          return stored;
        });
        requests.push(download.send(), upload.send());
        try {
          await gate.ready(2);
          await f.change(true, kind);
          await f.change(false, kind);
        } finally {
          gate.release();
        }
        const results = await Promise.all(requests);
        expect(results.map((r) => r.status)).toEqual([401, 401]);
        for (const result of results) await noDisclosure(result, f.data);
        expect(await upload.published()).toBe(false);
        expect(await download.published()).toBe(false);
        expect((await storage.head(upload.key)) === null).toBe(true);
        expect((await storage.head(download.key)) !== null).toBe(true);
      } finally {
        gate.release();
        await Promise.allSettled(requests);
        vi.restoreAllMocks();
        await f.close();
      }
    },
    180_000,
  );
});

// Use different roots so the pending snapshot and the direct calls do not
// contend for a lease. Hold the owner transaction after command lookup.
describe("folder command handoff", () => {
  it.each(["rotate", "replace", "revoke"] as const)(
    "leaves pending and claimed operations untouched after %s",
    async (kind) => {
      const f = await transportStack();
      const gate = barrier();
      const requests: Promise<Response>[] = [];
      try {
        await f.addPayer();
        const other = await registerRoot(f);
        const input = await f.authorize(f.selection({ folderId: other.folderId }));
        const draft = await f.reserve(input);
        const linkId = f.hub.folderConnection(f.deviceId)!.id;
        const path = "note.txt";
        const next = async () => {
          const id = await f.core.db.withTenant(f.tenant, (tx) =>
            queueFolderCall(tx, f.services, {
              kind: "read",
              agentId: f.agentId,
              eventId: f.eventId,
              call: { op: "read", folderId: f.folderId, path },
              revision: 1,
            }),
          );
          if (!id) throw new Error("Missing fixture operation");
          const cmd = await f.origin.next((frame) => frame.kind === "folder.command" && frame.id === id);
          return { id, route: `operations/${cmd.id}/` };
        };
        const first = await next();
        const claimed = await f.post(first.route + "claim", { linkId });
        expect(claimed.status).toBe(200);
        const { actionHash, nonce, revision } = FolderCallClaim.parse(await claimed.json());
        const permit = { actionHash, nonce, revision };
        const second = await next();
        const state = async () => {
          const ops = await f.seed.query(
            "select state, result is not null as done from app.local_folder_operations where id=any($1::uuid[]) order by id",
            [[first.id, second.id]],
          );
          const lease = await f.seed.query(
            "select frozen_at is not null as frozen from app.local_folder_leases where preparation_id=$1",
            [draft.generation.preparationId],
          );
          return { rows: ops.rows, lease: lease.rows };
        };
        const before = await state();
        expect(before.rows.map((r) => r.state).sort()).toEqual(["claimed", "queued"]);
        expect(before.lease).toEqual([{ frozen: false }]);
        const start = f.core.db.withTenant.bind(f.core.db);
        vi.spyOn(f.core.db, "withTenant").mockImplementation(async (...args) => {
          if (args[0].userId === f.ownerId) await gate.hold();
          return start(...args);
        });
        requests.push(
          f.post(second.route + "claim", { linkId }),
          f.post(first.route + "permit", { linkId, permit }),
          f.post(first.route + "result", {
            linkId,
            permit,
            result: { kind: "read", path, text: "OK", sha256: sha256Hex("OK") },
          }),
          f.post(draft.route + "frozen", draft.proof),
        );
        try {
          await gate.ready(requests.length);
          await f.change(false, kind);
        } finally {
          gate.release();
        }
        const responses = await Promise.all(requests);
        expect(responses.map((r) => r.status)).toEqual([401, 401, 401, 401]);
        for (const r of responses) await noDisclosure(r, Buffer.from(path));
        expect(await state()).toEqual(before);
      } finally {
        gate.release();
        await Promise.allSettled(requests);
        vi.restoreAllMocks();
        await f.close();
      }
    },
    180_000,
  );
});

async function reviewChoicesForTest(f: Awaited<ReturnType<typeof transportStack>>) {
  const r = await pendingReturn(f);
  const grant = await r.grant();
  expect(grant.status).toBe(200);
  const { items } = FolderResultGrant.parse(await grant.json());
  const select = {
    ...r.ref,
    resultId: r.resultId,
    digest: "c".repeat(64),
    selectionId: randomUUID(),
    itemIds: items.map((i) => i.itemId),
  };
  const receipt = {
    resultId: r.resultId,
    selectionId: select.selectionId,
    generation: r.ref.generation,
    items: select.itemIds.map((itemId) => ({ itemId, outcome: "applied" })),
  };
  return {
    grant: r.grant,
    preparation: r.g.preparationId,
    choose: () => f.post(r.local + "apply", select),
    confirm: () => f.post(r.local + "applied", { ...r.ref, digest: select.digest, receipt }),
  };
}

// Each operation has its own transaction. A previous decision cannot be
// borrowed for a later step, even with a second replica serving the change.
describe("folder review and renewal during a device change", () => {
  it.each(["rotate", "replace", "revoke"] as const)(
    "preserves the committed selection and lease when %s wins",
    async (kind) => {
      const gate = barrier();
      const requests: Promise<Response>[] = [];
      const hook = observeAdmission();
      const f = await transportStack().finally(() => hook.mockRestore());
      try {
        const first = await reviewChoicesForTest(f);
        const second = await reviewChoicesForTest(f);
        expect((await first.choose()).status).toBe(200);
        const { execution: g, session, start } = await f.bind();
        const renew = () => f.server(`execution/${session}/renew`, { generation: g });
        const grant = () => f.server(`execution/${start.id}/grant`, { generation: g });
        expect((await renew()).status).toBe(200);
        expect((await grant()).status).toBe(200);
        const durable = async () => {
          const ids = [first.preparation, second.preparation, g.preparationId];
          const result = await f.seed.query(
            "select count(*)::int as n from app.local_folder_receipts where preparation_id=any($1::uuid[]) and kind='applied'",
            [ids],
          );
          const lease = await f.seed.query(
            "select last_contact_at::text as stamp from app.local_folder_leases where preparation_id=$1",
            [g.preparationId],
          );
          return { n: result.rows[0].n, stamp: lease.rows[0].stamp };
        };
        afterAdmission = gate.hold;
        requests.push(second.grant(), second.choose(), first.confirm(), grant(), renew());
        let before: Awaited<ReturnType<typeof durable>>;
        try {
          await gate.ready(5);
          await f.change(false, kind);
          await f.change(true, kind);
          before = await durable();
        } finally {
          afterAdmission = undefined;
          gate.release();
        }
        const responses = await Promise.all(requests);
        expect(responses.map((r) => r.status)).toEqual([401, 401, 401, 401, 401]);
        expect(await durable()).toEqual(before);
        for (const r of responses) await noDisclosure(r, Buffer.from("private.txt"));
      } finally {
        afterAdmission = undefined;
        gate.release();
        await Promise.allSettled(requests);
        vi.restoreAllMocks();
        await f.close();
      }
    },
    180_000,
  );
});
