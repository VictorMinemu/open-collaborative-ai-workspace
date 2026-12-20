import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  WORK_SESSION_GRAINS as G,
  SessionArtifactTransferStatus,
  WorkSessionFileLookupResult,
} from "@ocw/contracts";
import { sessionArtifactTransfers } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import pg from "pg";
import { expect, it, vi } from "vitest";
import { Daemon, FakeRuntime } from "../../../../local-runtime/src/index";
import { type PairingReview, pairByDeviceCode } from "../../../../local-runtime/src/pair";
import { testDeviceSupervisor } from "../../../../local-runtime/src/testing-signed-device";
import { startTestStack, type TestStack } from "../../testing";
import { startArtifactStorage } from "../../testing-artifact-storage";
import { eventually } from "../../testing-device";
import { approveTestDevice } from "../../testing-device-grant";
import { setupAdmin } from "../../testing-dictation";
import { grantSessionActions, sessionView, workSessionCore } from "../../testing-work-session-core";
import { grantWorkHost, invite, linkRepo, settled, shareDevice } from "../../testing-workzone";
import { createSessionArtifactKeys, createSessionArtifactStorage } from "../artifact";

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

async function team(stack: TestStack) {
  const { client: admin } = await setupAdmin(stack, {
    name: "Publisher admin",
    email: "publisher@example.test",
  });
  const host = await invite(stack, admin, "host@example.test", "Host", "developer");
  const su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  try {
    const group = await workSessionCore(stack, admin, su, host.client);
    await group.device.close();
    const { requester, teammate, sponsor, unitId } = group;
    await grantSessionActions(
      admin,
      requester.userId,
      [G.FULL_CONTROL, G.PROMPT, G.FILES_VIEW, G.FILES_REQUEST, G.FILES_SHARE],
      unitId,
    );
    for (const member of [host, teammate, sponsor])
      await grantSessionActions(admin, member.userId, [G.FILES_VIEW], unitId);
    expect(
      (
        await admin.request("PUT", "/api/v1/work-zone-policy", {
          artifactStorageMode: "encrypted_only",
          expectedArtifactPolicyRevision: 1,
        })
      ).status,
    ).toBe(200);
    return group;
  } finally {
    await su.end();
  }
}

async function enroll(
  stack: TestStack,
  home: string,
  host: Awaited<ReturnType<typeof team>>["host"],
  ca: Buffer,
) {
  const authority = testDeviceSupervisor(stack.baseUrl);
  const name = "Artifact host";
  let approval: Promise<unknown> | undefined;
  const enrollment = {
    home,
    serverUrl: stack.baseUrl,
    authority,
    name,
    onReview: ({ userCode }: PairingReview) => {
      approval = approveTestDevice(host.client, userCode, name);
      void approval.catch(() => {});
    },
    out() {},
    warn() {},
    sleep: async (ms: number) => {
      if (!approval) throw new Error("Missing enrollment review");
      await approval;
      await new Promise((resolve) => setTimeout(resolve, ms));
    },
  };
  const { deviceId } = await pairByDeviceCode(enrollment);
  const log = vi.fn();
  const daemon = await Daemon.create({
    home,
    env: { CODEX_HOME: join(home, "codex") },
    authority,
    config: { serverUrl: stack.baseUrl, deviceId, deviceKeyRef: authority.context.reference },
    controlSocket: false,
    runtimes: [new FakeRuntime("claude-code", 0)],
    logger: { info: log, warn: log, debug: log, error: log },
    artifactCa: ca,
  });
  return { daemon, deviceId, log };
}

it("publishes a signed host's verified object and only the approved shares exactly once", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "ocw-artifact-host-")));
  const store = await startArtifactStorage();
  let api: TestStack | undefined;
  let running: Daemon | undefined;
  try {
    const stack = await startTestStack({
      useListenerOrigin: true,
      env: {
        OCW_S3_ENDPOINT: store.env.OCW_S3_ENDPOINT!,
        OCW_S3_PUBLIC_URL: store.origin,
        OCW_S3_BUCKET: store.env.OCW_S3_BUCKET,
        OCW_S3_REGION: store.env.OCW_S3_REGION,
        OCW_S3_ACCESS_KEY_ID: store.env.OCW_S3_ACCESS_KEY_ID!,
        OCW_S3_SECRET_ACCESS_KEY: store.secrets.resolveSync({
          provider: "env",
          key: "OCW_S3_SECRET_ACCESS_KEY",
        }),
      },
    });
    api = stack;
    const { host, requester, teammate, sponsor, organizationId, unitId, foreignOrg, outsider } =
      await team(stack);
    const { daemon, deviceId, log } = await enroll(stack, join(home, "profile"), host, store.ca);
    running = daemon;
    const repo = join(home, "review-project");
    mkdirSync(repo);
    const doc = Buffer.from("# Project summary\nOne point is ready for review.\n");
    const filename = "private-summary.md";
    writeFileSync(join(repo, filename), doc);
    const local = await daemon.registry.add(repo);
    await daemon.start();
    const projectId = await eventually(async () => {
      const response = await host.client.request("GET", "/api/v1/projects");
      return ((response.body?.projects ?? []) as Array<{ id: string; name: string }>).find(
        (p) => p.name === local.name,
      )?.id;
    });
    await linkRepo(stack, { organizationId, unitId, deviceId, projectId, linkedBy: host.userId });
    await shareDevice(host.client, deviceId, requester.userId);
    await grantWorkHost(stack, host.client, {
      deviceId,
      projectId,
      runtime: "claude-code",
      maxMode: "default",
    });
    await settled(stack, organizationId);
    const { client } = requester;
    const created = await client.request("POST", "/api/v1/work-sessions", {
      projectId,
      visibility: { kind: "project" },
    });
    expect(created.status).toBe(200);
    const sessionId = String(created.body!.id);
    const route = `/api/v1/work-sessions/${sessionId}`;
    const { checkoutGeneration } = await eventually(
      async () => (await sessionView(client, sessionId)).fileAccess,
    );
    const result = await client.request("POST", `${route}/files/lookup`, {
      kind: "search",
      prefix: "private",
      checkoutGeneration,
    });
    expect(result.status).toBe(200);
    const { files } = WorkSessionFileLookupResult.parse(result.body);
    expect(files.map((f) => f.path)).toEqual([filename]);
    const recipientIds = [teammate.userId, sponsor.userId];
    const command = {
      operationId: randomUUID(),
      policyRevision: 2,
      selection: { checkoutGeneration, handle: files[0]!.handle },
      recipientIds,
    };
    const { core, deviceHub } = stack.built;
    const actor = { organizationId, userId: requester.userId };
    const topic = `ws:${sessionId}`;
    const cursor = await core.db.withTenant(actor, (tx) => core.realtime.lastSeq(tx, topic));
    const receive = deviceHub.onAck.bind(deviceHub);
    const held: Parameters<typeof receive>[] = [];
    vi.spyOn(deviceHub, "onAck").mockImplementation(async (...args) => {
      if (args[0].deviceId === deviceId && args[1].artifactReceipt) {
        held.push(args);
        return;
      }
      return receive(...args);
    });
    const queued = await client.request("POST", `${route}/artifacts`, command);
    expect(queued.status).toBe(202);
    const { transferId } = SessionArtifactTransferStatus.parse(queued.body);
    const state = async () =>
      SessionArtifactTransferStatus.parse(
        (await client.request("GET", `${route}/artifacts/transfers/${transferId}`)).body,
      );
    const read = async (ctx = actor) =>
      core.db.withTenant(
        ctx,
        async (tx) =>
          (
            await tx.execute(sql`
      select filename,size_bytes,sha256 from app.session_artifacts where transfer_id=${transferId}`)
          ).rows,
      );
    const ack = await eventually(async () => held.find(([, frame]) => frame.commandId === transferId));
    expect(ack[1].ok).toBe(true);
    expect((await state()).status).toBe("pending");
    expect(await read()).toEqual([]);
    const proof = ack[1].artifactReceipt!;
    // A signed peer always has its binding; only an ADR-0104 legacy peer lacks one.
    const target = ack[0].binding!;
    // Even the real receipt cannot be settled by a member or another organization.
    for (const ctx of [actor, { organizationId: foreignOrg, userId: null }]) {
      await core.db.withTenant(ctx, async (tx) => {
        const attempted = await tx.execute(sql`select app.settle_session_artifact(
          ${transferId},${deviceId},${target.generation},${target.connectionId},${checkoutGeneration},${proof.receiptId}
        ) as actor`);
        expect(attempted.rows).toEqual([{ actor: null }]);
      });
    }
    expect(store.counts).toEqual({ puts: 1, refused: 0, unexpectedHeaders: 0 });
    await receive(...ack);
    await receive(...ack);
    const status = await state();
    expect(status.status).toBe("published");
    if (status.status !== "published") throw Error("Missing committed artifact");
    const { artifactId } = status;
    const expected = [{ filename, size_bytes: doc.length, sha256: sha256(doc) }];
    expect(await read()).toEqual(expected);
    for (const userId of recipientIds) expect(await read({ organizationId, userId })).toEqual(expected);
    expect(await read({ organizationId, userId: host.userId })).toEqual([]);
    expect(await read({ organizationId: foreignOrg, userId: outsider.userId })).toEqual([]);
    const row = await core.db.withTenant(actor, async (tx) => {
      const [t] = await tx
        .select()
        .from(sessionArtifactTransfers)
        .where(eq(sessionArtifactTransfers.id, transferId));
      if (!t?.keyRef) throw Error("Missing storage binding");
      expect(t).toMatchObject({
        status: "published",
        ack: "accepted",
        ackReceiptId: proof.receiptId,
        attemptState: "complete",
        verification: "verified",
      });
      const ownership = await tx.execute(sql`
        select q.kind,case when q.kind='candidate' then q.due_at=t.retire_at
          else q.due_at>=t.upload_until and q.due_at<=t.expires_at end as scheduled
        from app.session_artifact_cleanup q join app.session_artifact_transfers t on t.id=q.transfer_id
        where t.id=${transferId} and q.deleted_at is null order by q.kind`);
      expect(ownership.rows).toEqual([
        { kind: "candidate", scheduled: true },
        { kind: "staging", scheduled: true },
      ]);
      const shares = await tx.execute(
        sql`select recipient_id,generation from app.session_artifact_shares where transfer_id=${transferId} and state='active' order by recipient_id`,
      );
      expect(shares.rows).toEqual(
        [...recipientIds].sort().map((recipient_id) => ({ recipient_id, generation: 1 })),
      );
      const audits =
        await tx.execute(sql`select result,user_id,device_id,actor_id,resource_id,metadata from app.audit_events
        where session_id=${sessionId} and action='work_session.artifact_published'`);
      expect(audits.rows).toEqual([
        {
          result: "success",
          user_id: requester.userId,
          actor_id: requester.userId,
          device_id: deviceId,
          resource_id: artifactId,
          metadata: { transferId },
        },
      ]);
      return t;
    });
    const storage = createSessionArtifactStorage(core.env, core.secretStore, {
      mode: "encrypted_only",
      maxBytes: 1024 * 1024,
      keys: {
        async put() {
          throw Error("Read only");
        },
        get: (aad, id) =>
          core.db.withTenant(actor, (tx) =>
            createSessionArtifactKeys(tx, core.secrets, actor.userId).get(aad, id),
          ),
      },
    });
    if (!storage || !row.keyRef) throw Error("Storage unavailable");
    const bytes = await storage.read(
      { organizationId, sessionId, transferId, sha256: sha256(doc), sizeBytes: doc.length },
      { kind: "candidate", id: row.candidateId, stagingId: row.stagingId, keyRef: row.keyRef },
    );
    try {
      expect(sha256(bytes)).toBe(sha256(doc));
    } finally {
      bytes.fill(0);
    }
    const replay = await core.realtime.replay({ organizationId, userId: host.userId }, topic, cursor);
    const events = replay.events.filter(
      (e) =>
        e.type === "work_session.access_changed" || e.type === "artifact.created" || e.type === "file.shared",
    );
    expect(events.map((e) => e.data)).toEqual([{ sessionId }]);
    const published = await core.realtime.replay(actor, `user:${actor.userId}`, 0);
    expect(published.events.filter((e) => e.type === "artifact.created").map((e) => e.data)).toEqual([
      { type: "artifact.created", sessionId, artifactId },
    ]);
    for (const userId of recipientIds) {
      const personal = await core.realtime.replay({ organizationId, userId }, `user:${userId}`, 0);
      expect(personal.events.filter((e) => e.type === "artifact.created").map((e) => e.data)).toEqual([
        { type: "artifact.created", sessionId, artifactId },
      ]);
      expect(personal.events.filter((e) => e.type === "file.shared").map((e) => e.data)).toEqual([
        { type: "file.shared", sessionId, fileId: artifactId, userId },
      ]);
    }
    const unshared = await core.realtime.replay(
      { organizationId, userId: host.userId },
      `user:${host.userId}`,
      0,
    );
    expect(unshared.events.some((e) => e.type === "artifact.created" || e.type === "file.shared")).toBe(
      false,
    );
    const output = JSON.stringify([events, log.mock.calls]);
    for (const marker of [
      filename,
      repo,
      sha256(doc),
      row.keyRef,
      row.stagingId,
      row.candidateId,
      files[0]!.handle,
      store.origin,
      "X-Amz-",
      "Bearer ",
    ])
      expect(output.includes(marker)).toBe(false);
    expect(store.counts.puts).toBe(1);
  } finally {
    try {
      await running?.stop();
    } finally {
      try {
        await api?.stop();
      } finally {
        await store.stop();
        rmSync(home, { recursive: true, force: true });
      }
    }
  }
}, 180000);
