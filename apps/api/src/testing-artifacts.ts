import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  ArtifactPolicyRevision,
  WORK_SESSION_GRAINS as G,
  RUNTIME_ARTIFACT_ROUTE,
  SessionArtifactClaim,
  SessionArtifactCompletion,
  SessionArtifactUploadInstruction,
  type SessionFileSelection,
  SessionFilesQueryFrame,
  WorkSessionFileLookupResult,
} from "@ocw/contracts";
import { sql } from "drizzle-orm";
import pg from "pg";
import { expect } from "vitest";
import { sessionArtifactAad } from "./modules/artifact/session-storage";
import { createPermissionService } from "./modules/organization";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "./testing";
import { encryptArtifact, startArtifactStorage } from "./testing-artifact-storage";
import { eventually, FakeDevice } from "./testing-device";
import { type DeviceReplicas, startDeviceReplicas } from "./testing-device-replicas";
import { deviceBarrier, grantSessionActions, workSessionCore } from "./testing-work-session-core";
import {
  CLAUDE_CATALOG,
  grantWorkHost,
  invite,
  settled,
  shareDevice,
  startSession,
} from "./testing-workzone";

type ReviewedStart = (setup: {
  admin: TestClient;
  group: Awaited<ReturnType<typeof workSessionCore>>;
  peer: FakeDevice;
  stack: TestStack;
}) => Promise<string>;

/** A real signed checkout with distinct session and device owners. Only the test host has
 * the two source observations. The publisher receives actual opaque handles over HTTP. */
export async function artifactFixture(
  options: { sessionArtifacts?: boolean; replicas?: boolean; reviewedStart?: ReviewedStart } = {},
) {
  const storage = options.sessionArtifacts ? await startArtifactStorage() : undefined;
  const env: Record<string, string> = storage
    ? {
        OCW_S3_ENDPOINT: storage.env.OCW_S3_ENDPOINT!,
        OCW_S3_PUBLIC_URL: storage.origin,
        OCW_S3_BUCKET: storage.env.OCW_S3_BUCKET,
        OCW_S3_REGION: storage.env.OCW_S3_REGION,
        OCW_S3_ACCESS_KEY_ID: storage.env.OCW_S3_ACCESS_KEY_ID!,
        OCW_S3_SECRET_ACCESS_KEY: storage.secrets.resolveSync({
          provider: "env",
          key: "OCW_S3_SECRET_ACCESS_KEY",
        }),
      }
    : {};
  const stack: TestStack & Partial<Pick<DeviceReplicas, "clientOnPeer">> = await (options.replicas
    ? startDeviceReplicas({ env })
    : startTestStack({ env })
  ).catch(async (error: unknown) => {
    await storage?.stop();
    throw error;
  });
  const su = new pg.Client({ connectionString: stack.db.superuserUrl });
  const peers = new Set<FakeDevice>();
  const close = async () => {
    try {
      await Promise.all([...peers].map((peer) => peer.close()));
    } finally {
      try {
        await su.end();
      } finally {
        try {
          await stack.stop();
        } finally {
          await storage?.stop();
        }
      }
    }
  };
  try {
    await su.connect();
    const admin = new TestClient(stack.baseUrl);
    const setup = await admin.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Admin",
      email: "artifact-admin@example.test",
      password: "disposable-fixture-password",
      orgName: "Publications",
    });
    expect(setup.status).toBe(200);
    const host = await invite(stack, admin, "artifact-host@example.test", "File host", "developer");
    const group = await workSessionCore(stack, admin, su, host.client);
    const {
      organizationId,
      unitId,
      requester: owner,
      teammate: collaborator,
      sponsor: preview,
      deviceId,
      projectId,
    } = group;
    peers.add(group.device);
    const { core, deviceHub: hub } = stack.built;
    const deps = { core, hub, perms: createPermissionService(core) };
    const actor = (person = owner) => ({ organizationId, userId: person.userId });
    const grant = (id: string, actions: Parameters<typeof grantSessionActions>[2]) =>
      grantSessionActions(admin, id, actions, unitId);
    const ownerRules = await grant(owner.userId, [
      G.FULL_CONTROL,
      G.PROMPT,
      G.FILES_VIEW,
      G.FILES_REQUEST,
      G.FILES_SHARE,
    ]);
    const collaboratorRules = await grant(collaborator.userId, [
      G.FILES_VIEW,
      G.FILES_REQUEST,
      G.FILES_DOWNLOAD,
    ]);
    const previewRules = await grant(preview.userId, [G.FILES_VIEW]);
    await grant(host.userId, [G.FILES_VIEW]);
    await shareDevice(host.client, deviceId, owner.userId);
    const hostGrant = await grantWorkHost(stack, host.client, {
      deviceId,
      projectId,
      runtime: "claude-code",
      maxMode: "default",
    });
    let peer = await FakeDevice.connect(stack.baseUrl, group.token, undefined, {
      recovery: true,
      ...(options.reviewedStart ? { claudeVersion: CLAUDE_CATALOG.runtimeVersion } : {}),
    });
    peers.add(peer);
    await group.device.close();
    await settled(stack, organizationId);
    if (options.reviewedStart) {
      await su.query("update app.devices set runtime_catalog=$2::jsonb where id=$1", [
        deviceId,
        JSON.stringify([CLAUDE_CATALOG]),
      ]);
    }
    const sessionId = options.reviewedStart
      ? await options.reviewedStart({ admin, group, peer, stack })
      : await startSession(
          owner.client,
          peer,
          projectId,
          { visibility: { kind: "project" } },
          { checkout: true },
        );
    const route = `/api/v1/work-sessions/${sessionId}`;
    if (!options.reviewedStart) {
      const assigned = await owner.client.request(
        "PUT",
        `${route}/participants/${collaborator.userId}/template`,
        { template: "collaborator", expectedRevision: 0 },
      );
      expect(assigned.status).toBe(200);
    }
    const checkoutGeneration = randomUUID();
    const reconnect = async (
      generation: string = checkoutGeneration,
      artifacts = options.sessionArtifacts,
      baseUrl = stack.baseUrl,
    ) => {
      const before = peer;
      peer = await FakeDevice.openPaired(baseUrl, group.token);
      peers.add(peer);
      const welcome = await peer.offerArtifactSession(!!artifacts);
      expect(welcome.sessionFiles).toBe(1);
      expect(welcome.sessionArtifacts).toBe(artifacts ? 1 : undefined);
      peer.send({
        type: "resume",
        sessions: [sessionId],
        checkouts: [{ sessionId, checkoutGeneration: generation }],
      });
      expect((await peer.next((f) => f.type === "resume.ack" || f.type === "error")).type).toBe("resume.ack");
      await deviceBarrier(peer);
      await before.close();
      await settled(stack, organizationId);
    };
    await reconnect();

    // Release every intercepted request even if a mutation or assertion fails.
    async function answer<T>(
      pending: Promise<T>,
      files: SessionFileSelection[],
      during?: () => Promise<void>,
    ) {
      const current = peer;
      let request: SessionFilesQueryFrame | undefined;
      try {
        request = SessionFilesQueryFrame.parse(await current.next((f) => f.type === "session.files.query"));
        if (request.query.kind === "validate") {
          const selected = request.query.selection;
          expect(
            files.some(
              (file) =>
                file.path === selected.path &&
                file.identity === selected.identity &&
                file.expiresAt === selected.expiresAt,
            ),
          ).toBe(true);
        }
        await during?.();
      } finally {
        if (request && current === peer) {
          const { requestId, sessionId, checkoutGeneration, deadline } = request;
          current.send({
            type: "session.files.result",
            requestId,
            sessionId,
            checkoutGeneration,
            deadline,
            result: { ok: true, files, truncated: false },
          });
        }
        await pending;
      }
      return pending;
    }
    const select = async (person = owner, validForMs = 60_000) => {
      const files = ["docs/result.md", "docs/results.md"].map((path, i) => ({
        path,
        identity: (i ? "b" : "a").repeat(43),
        expiresAt: new Date(Date.now() + validForMs).toISOString(),
      }));
      const result = await answer(
        person.client.request("POST", `${route}/files/lookup`, {
          kind: "search",
          prefix: "docs/",
          checkoutGeneration,
        }),
        files,
      );
      expect(result.status).toBe(200);
      const listed = WorkSessionFileLookupResult.parse(result.body);
      expect(listed.files.length).toBe(2);
      const policy = await admin.request("GET", "/api/v1/work-zone-policy");
      const policyRevision = ArtifactPolicyRevision.parse(policy.body?.artifactPolicyRevision);
      return files.map((file, i) => ({
        file,
        request: {
          operationId: randomUUID(),
          policyRevision,
          selection: { checkoutGeneration, handle: listed.files[i]!.handle },
          recipientIds: [collaborator.userId, preview.userId],
        },
      }));
    };
    const offline = async () => {
      await peer.close();
      await eventually(async () => !(await owner.client.request("GET", route)).body?.fileAccess);
    };
    const effects = async () =>
      core.db.withTenant({ organizationId, userId: null }, async (tx) => {
        const counts = await tx.execute<{ transfers: number; commands: number }>(sql`
        select (select count(*)::int from app.bot_work_session_files where work_session_id=${sessionId}) transfers,
          (select count(*)::int from app.device_commands where work_session_id=${sessionId} and kind <> 'session.start') commands`);
        return counts.rows[0];
      });
    const revoke = async (id: string) => {
      expect((await admin.request("DELETE", `/api/v1/permission-rules/${id}`)).status).toBe(200);
    };
    return {
      stack,
      storage,
      remote: stack.clientOnPeer?.(owner.client),
      hostGrant,
      admin,
      group,
      owner,
      host,
      collaborator,
      preview,
      previewRules,
      ownerRules,
      collaboratorRules,
      actor,
      deps,
      sessionId,
      checkoutGeneration,
      grant,
      revoke,
      select,
      answer,
      effects,
      offline,
      reconnect,
      close,
      get peer() {
        return peer;
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

/** Two ordinary API instances, one signed device and a disposable object store. */
export async function completionFixture(reviewedStart?: ReviewedStart) {
  const f = await artifactFixture({
    sessionArtifacts: true,
    replicas: true,
    ...(reviewedStart ? { reviewedStart } : {}),
  });
  const pending = new Set<string>();
  try {
    const policy = await f.admin.request("PUT", "/api/v1/work-zone-policy", {
      artifactStorageMode: "encrypted_only",
      expectedArtifactPolicyRevision: 1,
    });
    expect(policy.status).toBe(200);
    const token = await FakeDevice.exchange(f.stack.baseUrl, f.group.token);
    function post(id: string, action: string, body: unknown, replica = false, device = token) {
      const base = replica ? (f.stack as DeviceReplicas).peer.baseUrl : f.stack.baseUrl;
      return fetch(`${base}${RUNTIME_ARTIFACT_ROUTE}/${id}/${action}`, {
        method: "POST",
        body: JSON.stringify(body),
        headers: { authorization: `Bearer ${device}`, "content-type": "application/json" },
      });
    }
    async function begin(
      text: Buffer = Buffer.from("# Summary\nReady for review.\n"),
      recipientIds?: string[],
    ) {
      const [item] = await f.select(f.owner, 120000);
      if (!item || !f.remote || !f.storage) throw Error("Missing artifact fixture");
      const store = f.storage;
      if (recipientIds) item.request.recipientIds = recipientIds;
      const response = await f.answer(
        f.remote.request("POST", `/api/v1/work-sessions/${f.sessionId}/artifacts`, item.request),
        [item.file],
      );
      expect(response.status).toBe(202);
      const { id, payload } = await f.answer(f.peer.artifactCommand(f.sessionId), [item.file]);
      pending.add(id);
      expect(id).toBe(response.body?.transferId);
      const claim = () => post(id, "claim", payload);
      const answer = await claim();
      expect(answer.status).toBe(200);
      const {
        authority: { attemptId, stagingId, policyRevision },
      } = SessionArtifactClaim.parse(await answer.json());
      const manifest = {
        contentType: "text/markdown",
        sizeBytes: text.length,
        sha256: createHash("sha256").update(text).digest("hex"),
        policyRevision,
        checks: "passed",
      } as const;
      const body = { attemptId, manifest };
      const upload = await post(id, "upload", body);
      expect(upload.status).toBe(200);
      const grant = SessionArtifactUploadInstruction.safeParse(await upload.json()).data;
      if (!grant) throw Error("Missing staging instruction");
      const { url, key, headers } = grant;
      const aad = sessionArtifactAad({
        organizationId: f.actor().organizationId,
        sessionId: f.sessionId,
        transferId: id,
        sizeBytes: text.length,
        sha256: manifest.sha256,
      });
      async function put(bytes = text, differentKey = false) {
        const material = differentKey ? randomBytes(32) : Buffer.from(key, "base64");
        try {
          const encrypted = encryptArtifact(material, aad, bytes);
          expect(await store.put(url, encrypted, headers["content-type"])).toBe(200);
        } finally {
          material.fill(0);
        }
      }
      const complete = (other = false) => post(id, "complete", body, other);
      return { id, attemptId, stagingId, body, put, complete, claim };
    }
    async function inspect(id: string) {
      const record = await f.deps.core.db.withTenant(f.actor(), (tx) =>
        tx.execute<{
          candidate_id: string;
          generation: number;
          state: string;
          ack: string;
          verification: string;
          receipt_id: string | null;
          failure: string | null;
          status: string;
          active: number;
          objects: number;
          items: number;
        }>(sql`select t.candidate_id,t.attempt_generation as generation,t.attempt_state as state,t.ack,t.verification,t.receipt_id,t.failure,t.status,
  (select count(*)::int from app.session_artifact_shares s where s.transfer_id=t.id and state='active') active,
  (select count(*)::int from app.session_artifact_cleanup q where q.transfer_id=t.id and q.deleted_at is null) objects,
  (select count(*)::int from app.session_artifacts a where a.transfer_id=t.id) items
  from app.session_artifact_transfers t where t.id=${id}`),
      );
      expect(record.rows).toHaveLength(1);
      return record.rows[0]!;
    }
    // Expire the disposable operation using the database clock without
    // sleeping for a real upload lease or changing either API instance's time.
    async function expire(id: string) {
      const clock = new pg.Client({ connectionString: f.stack.db.superuserUrl });
      await clock.connect();
      try {
        await clock.query(
          `update app.session_artifact_transfers set expires_at=clock_timestamp(),upload_until=least(upload_until,clock_timestamp()-interval '1 millisecond'),
          claim_until=null where id=$1 and status='pending'`,
          [id],
        );
      } finally {
        await clock.end();
      }
    }
    async function release() {
      for (const id of pending) {
        f.peer.ack(id, false, "cancelled");
        pending.delete(id);
        await deviceBarrier(f.peer);
      }
    }
    async function publish(text?: Buffer, recipientIds?: string[]) {
      const e = await begin(text, recipientIds);
      await e.put();
      const result = await e.complete();
      expect(result.status).toBe(200);
      const { receiptId } = SessionArtifactCompletion.parse(await result.json());
      f.peer.send({
        type: "ack",
        commandId: e.id,
        ok: true,
        artifactReceipt: { transferId: e.id, receiptId },
      });
      await deviceBarrier(f.peer);
      pending.delete(e.id);
      const record = await f.deps.core.db.withTenant(
        f.actor(),
        async (tx) =>
          (
            await tx.execute<{ id: string; version: number }>(
              sql`select id,version from app.session_artifacts where transfer_id=${e.id}`,
            )
          ).rows[0],
      );
      if (!record) throw Error("Missing published artifact");
      return { artifactId: record.id, version: record.version, transferId: e.id };
    }
    return { f, begin, inspect, release, post, expire, publish };
  } catch (error) {
    await f.close();
    throw error;
  }
}
