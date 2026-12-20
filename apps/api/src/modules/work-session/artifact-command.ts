import { isDeepStrictEqual } from "node:util";
import {
  canonicalJson,
  SessionArtifactCommandFrame,
  type SessionArtifactFailure,
  SessionArtifactManifest,
  type SessionArtifactPublishPayload,
  SessionFileSelection,
  sessionArtifactContentType,
} from "@ocw/contracts";
import { deviceCommands, type Tx, tenantOf, sessionArtifactTransfers as transfers } from "@ocw/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { sha256Hex } from "../../lib/crypto";
import {
  assertCurrentDeviceAuthority,
  CommandUndeliverableError,
  type DeviceCommandRow,
  type DeviceRef,
  isVerifiedDeviceSocket,
  type VerifiedDeviceHttp,
  type VerifiedDeviceSocket,
} from "../device";
import { artifactStoragePolicy } from "./artifact-routes";
import { type ArtifactSelection, currentArtifactSource } from "./artifact-selection";
import { loadWorkZonePolicy, serverFileMaxBytes } from "./policy";

type Deps = Parameters<typeof currentArtifactSource>[1];
type Authority = VerifiedDeviceSocket | VerifiedDeviceHttp;
type Checked = NonNullable<Awaited<ReturnType<typeof authorizeArtifactCommand>>>;

// Run only in the authenticated publisher's transaction after locating the actor
// through the narrow device binding. The device supplies neither actor nor path.
export async function authorizeArtifactCommand(
  tx: Tx,
  deps: Deps,
  device: Authority,
  command: DeviceCommandRow,
) {
  const actor = tenantOf(tx);
  if (
    !actor.userId ||
    actor.organizationId !== device.organizationId ||
    command.deviceId !== device.deviceId ||
    command.organizationId !== actor.organizationId ||
    command.kind !== "session.artifact.publish" ||
    !command.workSessionId
  )
    return null;
  await assertCurrentDeviceAuthority(tx, device, device.transport);
  return checkSelection(tx, deps, command, device);
}

// Settlement already authenticated the device and persisted its receipt. A
// recovering worker has no socket authority. Resolve the signed checkout
// projection through the same live relay check as an authenticated HTTP claim.
export async function authorizeSettledArtifact(tx: Tx, deps: Deps, command: DeviceCommandRow) {
  if (command.status !== "acked" || !command.ackedAt || command.error !== null) return null;
  const checked = await checkSelection(tx, deps, command);
  const t = checked?.transfer;
  const manifest = SessionArtifactManifest.safeParse(t?.manifest).data;
  if (
    t?.ack !== "accepted" ||
    !manifest ||
    manifest.contentType !== sessionArtifactContentType(t.selection.path) ||
    manifest.policyRevision !== t.policyRevision ||
    manifest.sizeBytes > serverFileMaxBytes(deps.core.env) ||
    t.verification !== "verified" ||
    t.attemptState !== "verifying" ||
    !t.attemptId ||
    !t.receiptId ||
    t.receiptId !== t.ackReceiptId
  )
    return null;
  return { transfer: t, receiptId: t.receiptId };
}

async function checkSelection(tx: Tx, deps: Deps, command: DeviceCommandRow, device?: Authority) {
  const actor = tenantOf(tx);
  if (!actor.userId || actor.organizationId !== command.organizationId) return null;
  const frame = SessionArtifactCommandFrame.safeParse({
    type: "command",
    id: command.id,
    kind: command.kind,
    sessionId: command.workSessionId,
    payload: command.payload,
  }).data;
  if (!frame) return null;
  const { sessionId, payload } = frame;
  const [transfer] = await tx
    .select()
    .from(transfers)
    .where(
      and(
        eq(transfers.id, command.id),
        eq(transfers.commandId, command.id),
        eq(transfers.deviceId, command.deviceId),
        eq(transfers.workSessionId, sessionId),
        eq(transfers.actorId, actor.userId),
        eq(transfers.status, "pending"),
        sql`least(${transfers.expiresAt},${transfers.retireAt})>clock_timestamp()`,
      ),
    )
    .limit(1);
  if (!transfer) return null;
  const file = SessionFileSelection.safeParse(transfer.selection).data;
  if (
    !file ||
    !sessionArtifactContentType(file.path) ||
    file.identity !== payload.selectionIdentity ||
    file.expiresAt !== payload.expiresAt ||
    Date.parse(file.expiresAt) !== Date.parse(transfer.expiresAt) ||
    payload.checkoutGeneration !== transfer.checkoutGeneration ||
    transfer.policyRevision !== payload.policyRevision
  )
    return null;
  const selection: ArtifactSelection = {
    organizationId: actor.organizationId,
    actorId: actor.userId,
    sessionId,
    deviceId: command.deviceId,
    deviceGeneration: transfer.deviceGeneration,
    connectionId: transfer.connectionId,
    checkoutGeneration: transfer.checkoutGeneration,
    projectId: transfer.projectId,
    operationId: transfer.operationId,
    recipientIds: transfer.recipientIds,
    source: transfer.source,
    selection: file,
  };
  if (
    sha256Hex(canonicalJson({ ...selection, policyRevision: transfer.policyRevision })) !==
    transfer.requestHash
  )
    return null;
  const target =
    device?.transport === "socket"
      ? deps.hub.liveArtifactTarget(device, sessionId, actor.userId)
      : await deps.hub.sessionFileTarget(tx, deps.perms, selection);
  if (
    !target?.sessionArtifacts ||
    target.proof.c !== transfer.connectionId ||
    target.proof.g !== transfer.deviceGeneration ||
    target.checkoutGeneration !== transfer.checkoutGeneration ||
    (device?.transport === "http" && device.generation !== transfer.deviceGeneration)
  )
    return null;
  const witness = await currentArtifactSource(tx, deps, selection, target);
  if (!witness) return null;
  const policy = await artifactStoragePolicy(tx, deps.core, sessionId, payload.policyRevision);
  if (!policy) return null;
  return { transfer, target, witness, policy, payload };
}

// The first pass runs inside the hub's device-only batch. An old, replaced or
// expired peer learns nothing about the publisher or selection.
export async function prepareArtifactCommand(
  tx: Tx,
  deps: Deps,
  device: DeviceRef,
  command: DeviceCommandRow,
) {
  const unavailable = (reason: SessionArtifactFailure) =>
    new ArtifactDelivery(deps, device, command, null, reason);
  if (
    !isVerifiedDeviceSocket(device) ||
    !device.binding ||
    !command.workSessionId ||
    command.deviceId !== device.deviceId ||
    command.organizationId !== device.organizationId
  )
    return unavailable("unavailable");
  if (!deps.hub.liveArtifactTarget(device, command.workSessionId, device.ownerUserId))
    return unavailable("unsupported");
  if (typeof command.payload.expiresAt === "string" && Date.parse(command.payload.expiresAt) <= Date.now())
    return unavailable("expired");
  const frame = SessionArtifactCommandFrame.safeParse({
    type: "command",
    id: command.id,
    kind: command.kind,
    sessionId: command.workSessionId,
    payload: command.payload,
  }).data;
  if (!frame) return unavailable("unavailable");
  const rules = await loadWorkZonePolicy(tx);
  if (rules.artifactStorageMode === "disabled") return unavailable("storage_disabled");
  if (rules.artifactPolicyRevision !== frame.payload.policyRevision) return unavailable("policy_changed");
  const { generation, connectionId } = device.binding;
  const {
    rows: [row],
  } = await tx.execute<{ actor_id: string; work_session_id: string }>(sql`
  select * from app.session_artifact_device_binding(${command.id},${device.deviceId},${generation},${connectionId},${frame.payload.checkoutGeneration})`);
  if (!row || row.work_session_id !== command.workSessionId) return unavailable("unavailable");
  return new ArtifactDelivery(deps, device, command, row.actor_id, "access_denied");
}

/** A private, one-flush admission. The only I/O outside PostgreSQL locks is
 * the bounded host validation. Neither the file path nor an upload grant is sent
 * in the durable command. */
export class ArtifactDelivery {
  private prepared?: Checked;
  private confirmed = false;
  constructor(
    private readonly deps: Deps,
    private readonly device: DeviceRef,
    private readonly command: DeviceCommandRow,
    private readonly actorId: string | null,
    private reason: SessionArtifactFailure,
  ) {}
  private get expired() {
    const deadline = this.command.payload.expiresAt;
    return typeof deadline === "string" && Date.parse(deadline) <= Date.now();
  }
  private current() {
    const { device, actorId, prepared } = this;
    if (!prepared || !actorId || this.expired) return false;
    const target = this.deps.hub.liveArtifactTarget(device, prepared.payload.sessionId, actorId);
    return target?.proof.h === prepared.target.proof.h;
  }
  private async check(tx: Tx) {
    if (!isVerifiedDeviceSocket(this.device) || !this.actorId || this.expired) return null;
    return authorizeArtifactCommand(tx, this.deps, this.device, this.command);
  }
  private async authorize() {
    if (!this.actorId) return false;
    const checked = await this.deps.core.db.withTenant(
      { organizationId: this.device.organizationId, userId: this.actorId },
      (tx) => this.check(tx),
    );
    if (!checked) return false;
    this.prepared = checked;
    return this.current();
  }
  async hydrate(): Promise<SessionArtifactPublishPayload> {
    const prepared = this.prepared;
    if (prepared && this.current()) {
      const selection = prepared.transfer.selection;
      const checked = await this.deps.hub.lookupSessionFiles(this.deps.perms, prepared.target, {
        kind: "validate",
        selection,
      });
      if (
        checked?.ok &&
        !checked.truncated &&
        isDeepStrictEqual(checked.files, [selection]) &&
        this.current()
      ) {
        this.confirmed = true;
        return prepared.payload;
      }
      this.reason = "source_changed";
    }
    throw new CommandUndeliverableError("access_revoked");
  }

  guard() {
    return {
      eligible: this.actorId !== null,
      artifact: { actorId: this.actorId, authorize: () => this.authorize(), current: () => this.current() },
      allowed: async (tx: Tx) => {
        if (!this.confirmed || !this.current()) return false;
        const fresh = await this.check(tx);
        if (!fresh) {
          const policy = await loadWorkZonePolicy(tx);
          if (policy.artifactStorageMode === "disabled") this.reason = "storage_disabled";
          else if (policy.artifactPolicyRevision !== this.prepared?.payload.policyRevision)
            this.reason = "policy_changed";
        }
        return !!fresh && isDeepStrictEqual(this.prepared, fresh);
      },
      deny: async (tx: Tx) => {
        const { command, device } = this;
        const error = this.expired ? "expired" : this.reason;
        const [failed] = await tx
          .update(deviceCommands)
          .set({ status: "failed", error, ackedAt: sql`clock_timestamp()` })
          .where(
            and(
              eq(deviceCommands.id, command.id),
              eq(deviceCommands.deviceId, device.deviceId),
              eq(deviceCommands.kind, "session.artifact.publish"),
              inArray(deviceCommands.status, ["pending", "sent"]),
            ),
          )
          .returning();
        if (failed)
          await this.deps.core.audit.record(tx, {
            action: "work_session.artifact_dispatch",
            actorKind: "device",
            actorId: device.deviceId,
            userId: this.actorId,
            sessionId: command.workSessionId,
            deviceId: device.deviceId,
            resourceType: "session_artifact_transfer",
            resourceId: command.id,
            result: "denied",
            metadata: { error },
          });
        // The failed outbox row and its private transfer settle together. No prompt
        // or bot-file acknowledgement is involved.
        return undefined;
      },
    };
  }
}
