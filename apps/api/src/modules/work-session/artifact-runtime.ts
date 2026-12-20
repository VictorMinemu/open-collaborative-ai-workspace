import { isDeepStrictEqual } from "node:util";
import {
  Id,
  SESSION_ARTIFACT_DOCUMENT_MAX_BYTES,
  SessionArtifactClaim,
  SessionArtifactClaimRequest,
  SessionArtifactCommandFrame,
  SessionArtifactCompleteRequest,
  SessionArtifactUploadRequest,
} from "@ocw/contracts";
import { deviceCommands, devices, type Tx, sessionArtifactTransfers as transfers } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { App } from "../../core";
import { HttpError, notFound } from "../../lib/errors";
import { completeSessionArtifact, issueArtifactUpload, reserveArtifactUpload } from "../artifact";
import { deviceJwtOnly, type VerifiedDeviceHttp, withDeviceHttp } from "../device";
import { authorizeArtifactCommand } from "./artifact-command";
import { serverFileMaxBytes } from "./policy";
import { sharedTransferSlots } from "./transfer-slots";

const params = z.strictObject({ transferId: Id });
type Deps = Parameters<typeof authorizeArtifactCommand>[1];
type Live = NonNullable<Awaited<ReturnType<typeof authorizeArtifactCommand>>>;

// Identify the publisher from one delivered command. Never infer it from the
// person who owns the device, a cookie, or a caller-provided session id.
async function publisher(deps: Deps, device: VerifiedDeviceHttp, id: string) {
  return withDeviceHttp(deps.core, device, null, async (tx) => {
    const [row] = await tx
      .select({ command: deviceCommands, connection: devices.currentConnectionId })
      .from(deviceCommands)
      .innerJoin(
        devices,
        and(
          eq(devices.id, deviceCommands.deviceId),
          eq(devices.organizationId, deviceCommands.organizationId),
        ),
      )
      .where(
        and(
          eq(deviceCommands.id, id),
          eq(deviceCommands.deviceId, device.deviceId),
          eq(deviceCommands.kind, "session.artifact.publish"),
          eq(deviceCommands.status, "sent"),
        ),
      )
      .for("share");
    if (!row?.connection) return null;
    const c = row.command;
    const frame = SessionArtifactCommandFrame.safeParse({
      type: "command",
      id,
      kind: c.kind,
      sessionId: c.workSessionId,
      payload: c.payload,
    }).data;
    if (!frame) return null;
    const result = await tx.execute<{ actor_id: string; work_session_id: string }>(sql`
    select * from app.session_artifact_device_binding(${id},${device.deviceId},${device.generation},${row.connection},${frame.payload.checkoutGeneration})`);
    const bound = result.rows[0];
    if (!bound || bound.work_session_id !== frame.sessionId) return null;
    return { actorId: bound.actor_id, sessionId: frame.sessionId };
  });
}

export async function withArtifactRuntime<T>(
  deps: Deps,
  device: VerifiedDeviceHttp,
  id: string,
  operation: "claim" | "stage" | "upload" | "complete",
  run: (tx: Tx, live: Live) => Promise<T | null>,
) {
  const actor = await publisher(deps, device, id);
  const result = await withDeviceHttp(deps.core, device, actor?.actorId ?? null, async (tx) => {
    let value: T | null = null;
    if (actor) {
      const [command] = await tx
        .select()
        .from(deviceCommands)
        .where(
          and(
            eq(deviceCommands.id, id),
            eq(deviceCommands.deviceId, device.deviceId),
            eq(deviceCommands.workSessionId, actor.sessionId),
            eq(deviceCommands.status, "sent"),
          ),
        )
        .for("share");
      const live = command && (await authorizeArtifactCommand(tx, deps, device, command));
      if (live) value = await run(tx, live);
    }
    await deps.core.audit.record(tx, {
      action: `work_session.artifact_${operation}`,
      actorKind: "device",
      actorId: device.deviceId,
      deviceId: device.deviceId,
      userId: actor?.actorId ?? null,
      sessionId: actor?.sessionId ?? null,
      resourceType: "session_artifact_transfer",
      resourceId: id,
      result: value ? "success" : "denied",
    });
    return value;
  });
  if (!result) throw notFound();
  return result;
}

async function lockAttempt(tx: Tx, t: Live["transfer"]) {
  const {
    rows: [issued],
  } = await tx.execute<{ id: string | null }>(sql`
   select app.claim_session_artifact(${t.id},${t.deviceId},${t.deviceGeneration},${t.connectionId},${t.checkoutGeneration}) as id`);
  if (!issued?.id) return null;
  const [current] = await tx
    .select()
    .from(transfers)
    .where(and(eq(transfers.id, t.id), eq(transfers.attemptId, issued.id)));
  if (!current?.claimUntil) return null;
  return { ...current, claimUntil: current.claimUntil, attemptId: issued.id };
}

async function claim(tx: Tx, deps: Deps, live: Live, body: SessionArtifactClaimRequest) {
  const { transfer: t, policy, payload } = live;
  if (!isDeepStrictEqual(payload, body)) return null;
  const { core } = deps;
  const origin = core.env.OCW_S3_PUBLIC_URL && URL.parse(core.env.OCW_S3_PUBLIC_URL)?.origin;
  if (!origin || !core.env.OCW_S3_BUCKET) return null;
  const current = await lockAttempt(tx, t);
  if (!current) return null;
  const verified = current.verification === "verified";
  const response = SessionArtifactClaim.safeParse({
    state: verified ? "verified" : current.attemptState,
    operationId: t.operationId,
    selection: t.selection,
    policy: {
      ...payload,
      mode: policy.mode,
      maxBytes: Math.min(SESSION_ARTIFACT_DOCUMENT_MAX_BYTES, serverFileMaxBytes(core.env)),
    },
    authority: {
      transferId: t.id,
      sessionId: t.workSessionId,
      attemptId: current.attemptId,
      stagingId: current.stagingId,
      organizationId: t.organizationId,
      policyRevision: t.policyRevision,
      storageOrigin: origin,
      bucket: core.env.OCW_S3_BUCKET,
      // The short copy lease belongs to the API worker. Keep the host's
      // original command deadline stable across verification and takeover.
      expiresAt: new Date(
        current.attemptState === "verifying" && current.uploadUntil
          ? Math.min(Date.parse(current.uploadUntil), Date.parse(current.retireAt))
          : Date.parse(current.claimUntil),
      ).toISOString(),
    },
    ...(current.manifest ? { manifest: current.manifest } : {}),
    ...(verified ? { receiptId: current.receiptId } : {}),
  }).data;
  if (!response) throw notFound();
  return response;
}

export function registerArtifactRuntime(app: App, deps: Deps) {
  app.register(async (scope) => {
    scope.addHook("onRequest", async (_req, reply) => {
      reply.header("Cache-Control", "no-store");
    });
    const guard = deviceJwtOnly(deps.core, deps.perms);
    scope.post(
      "/runtime/artifacts/:transferId/complete",
      {
        config: { authz: "device" },
        schema: { hide: true, params, body: SessionArtifactCompleteRequest },
        onRequest: guard,
        bodyLimit: 2048,
      },
      async (req) => {
        const { transferId } = params.parse(req.params);
        const request = SessionArtifactCompleteRequest.parse(req.body);
        const device = req.device as VerifiedDeviceHttp;
        const { core } = deps;
        const release = sharedTransferSlots(core).take(device.organizationId);
        if (!release) throw new HttpError(503, "busy", "File transfer capacity reached");
        try {
          return await completeSessionArtifact(core, request, serverFileMaxBytes(core.env), (run) =>
            withArtifactRuntime(deps, device, transferId, "complete", (tx, live) =>
              run(tx, live.transfer, live.policy.mode),
            ),
          );
        } finally {
          release();
        }
      },
    );
    scope.post(
      "/runtime/artifacts/:transferId/upload",
      {
        config: { authz: "device" },
        schema: { hide: true, params, body: SessionArtifactUploadRequest },
        onRequest: guard,
        bodyLimit: 2048,
      },
      async (req) => {
        const { transferId } = params.parse(req.params);
        const request = SessionArtifactUploadRequest.parse(req.body);
        const device = req.device as VerifiedDeviceHttp;
        const { core } = deps;
        const release = sharedTransferSlots(core).take(device.organizationId);
        if (!release) throw new HttpError(503, "busy", "File transfer capacity reached");
        try {
          const current = async (tx: Tx, live: Live) => {
            if (request.attemptId !== live.transfer.attemptId) return null;
            const transfer = await lockAttempt(tx, live.transfer);
            if (!transfer || transfer.attemptId !== request.attemptId) return null;
            return { transfer, request, mode: live.policy.mode, maxBytes: serverFileMaxBytes(core.env) };
          };
          const stagingId = await withArtifactRuntime(deps, device, transferId, "stage", async (tx, live) => {
            const binding = await current(tx, live);
            return binding && reserveArtifactUpload(tx, core, binding);
          });
          return await withArtifactRuntime(deps, device, transferId, "upload", async (tx, live) => {
            const binding = await current(tx, live);
            return binding && issueArtifactUpload(tx, core, binding, stagingId);
          });
        } finally {
          release();
        }
      },
    );
    scope.post(
      "/runtime/artifacts/:transferId/claim",
      {
        config: { authz: "device" },
        schema: { hide: true, params, body: SessionArtifactClaimRequest },
        onRequest: guard,
        bodyLimit: 2048,
      },
      async (req) => {
        const { transferId } = params.parse(req.params);
        const body = SessionArtifactClaimRequest.parse(req.body);
        return withArtifactRuntime(deps, req.device as VerifiedDeviceHttp, transferId, "claim", (tx, live) =>
          claim(tx, deps, live, body),
        );
      },
    );
  });
}
