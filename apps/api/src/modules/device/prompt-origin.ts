import { randomUUID } from "node:crypto";
import {
  canonicalPromptBody,
  Id,
  INSTALLED_WORKSPACE_ORIGIN,
  PROMPT_ORIGIN_HEADER,
  PROMPT_ORIGIN_TTL_MS,
  PromptOriginChallenge,
  type PromptOriginConfirmFrame,
  PromptOriginRequest,
  PromptOriginTarget,
  type WorkspaceViewer,
  workspaceViewerKey,
} from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, authOf, type Core, tenant } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { forbidden } from "../../lib/errors";
import { createPermissionService, type PermissionService } from "../organization";
import { assertCurrentDeviceAuthority, lockLiveDevice, type VerifiedDeviceSocket } from "./auth";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const Record = PromptOriginChallenge.extend({
  organizationId: Id,
  userId: Id,
  sessionId: Id,
  deviceId: Id,
  generation: z.number().int().positive(),
  keyId: digest,
  connectionId: Id,
  workspaceHash: digest,
  intentHash: digest,
});
type Origin = z.infer<typeof Record>;
const workspace = (core: Core) => sha256Hex(new URL(core.env.OCW_PUBLIC_API_URL).origin);
const intent = (operationId: string, target: string, hash: string) =>
  sha256Hex(JSON.stringify(["POST", target, operationId, hash]));
const key = (stage: "pending" | "confirmed", id: string) => `work-prompt-origin:${stage}:${id}`;

async function save(core: Core, stage: "pending" | "confirmed", record: Origin) {
  const remaining = record.expiresAt - Date.now();
  if (remaining <= 0) return false;
  return (
    (await core.bus.pub.set(key(stage, record.challengeId), JSON.stringify(record), {
      condition: "NX",
      expiration: { type: "PX", value: remaining },
    })) === "OK"
  );
}

// GETDEL gives each stage one attempt across all replicas. No retry extends the deadline.
// The API never stores a prompt, URL, cookie or user-controlled clear text here.
async function take(core: Core, stage: "pending" | "confirmed", id: string) {
  const raw = await core.bus.pub.getDel(key(stage, id));
  if (!raw) return null;
  try {
    const record = Record.parse(JSON.parse(raw));
    return record.challengeId === id &&
      record.expiresAt > Date.now() &&
      record.workspaceHash === workspace(core)
      ? record
      : null;
  } catch {
    return null;
  }
}

export function registerPromptOrigins(app: App, core: Core) {
  const perms = createPermissionService(core);
  app.post(
    "/work-prompt-origins",
    {
      preHandler: core.identity.requireUser,
      config: { authz: "user", rateLimit: { max: 60, timeWindow: "1 minute" } },
      schema: { body: PromptOriginRequest, response: { 200: PromptOriginChallenge } },
    },
    async (req, reply) => {
      const auth = authOf(req);
      const input = req.body;
      if (
        req.headers.origin !== INSTALLED_WORKSPACE_ORIGIN ||
        req.headers["x-ocw-viewer"] !== workspaceViewerKey(auth)
      )
        throw forbidden();
      const device = await core.db.withTenant(tenant(req), (tx) => lockLiveDevice(tx, perms, input.deviceId));
      markDecided(req);
      if (
        !device?.connectionId ||
        device.ownerUserId !== auth.userId ||
        device.generation !== input.generation
      )
        throw forbidden();
      const challenge = {
        challengeId: randomUUID(),
        operationId: input.operationId,
        expiresAt: Date.now() + PROMPT_ORIGIN_TTL_MS,
      };
      const record = Record.parse({
        ...challenge,
        organizationId: auth.organizationId,
        userId: auth.userId,
        sessionId: auth.sessionId,
        deviceId: device.deviceId,
        generation: device.generation,
        keyId: device.keyId,
        connectionId: device.connectionId,
        workspaceHash: workspace(core),
        intentHash: intent(input.operationId, input.target, input.digest),
      });
      if (!(await save(core, "pending", record))) throw forbidden();
      return reply.header("cache-control", "no-store").send(challenge);
    },
  );
}

export async function confirmPromptOrigin(
  core: Core,
  device: VerifiedDeviceSocket,
  frame: PromptOriginConfirmFrame,
) {
  const record = await take(core, "pending", frame.challengeId);
  if (
    !record ||
    record.operationId !== frame.operationId ||
    record.organizationId !== device.organizationId ||
    record.userId !== device.ownerUserId ||
    record.deviceId !== device.deviceId ||
    !device.binding ||
    record.generation !== device.binding.generation ||
    record.connectionId !== device.binding.connectionId ||
    record.keyId !== device.binding.keyId
  )
    return false;
  const actor = {
    organizationId: device.organizationId,
    userId: device.ownerUserId,
    sessionId: record.sessionId,
  };
  await core.db.withTenant(actor, async (tx) => {
    await assertCurrentDeviceAuthority(tx, device);
    await core.audit.record(tx, {
      action: "device.prompt_origin_verified",
      resourceType: "device",
      resourceId: device.deviceId,
      actorKind: "device",
      actorId: device.deviceId,
      deviceId: device.deviceId,
      userId: device.ownerUserId,
      result: "success",
      metadata: { operationId: record.operationId },
    });
    await assertCurrentDeviceAuthority(tx, device);
  });
  // A confirmed record cannot outlive the authority that issued the receipt.
  return save(core, "confirmed", { ...record, expiresAt: Math.min(record.expiresAt, device.expiresAt) });
}

type Bound = { record: Origin; perms: PermissionService };
const bound = new WeakMap<FastifyRequest, Bound>();

async function current(tx: Tx, { record, perms }: Bound) {
  const actor = tenantOf(tx);
  if (
    actor.organizationId !== record.organizationId ||
    actor.userId !== record.userId ||
    actor.sessionId !== record.sessionId
  )
    throw forbidden();
  const device = await lockLiveDevice(tx, perms, record.deviceId);
  if (
    !device ||
    device.ownerUserId !== record.userId ||
    device.generation !== record.generation ||
    device.connectionId !== record.connectionId ||
    device.keyId !== record.keyId ||
    Date.now() >= record.expiresAt
  )
    throw forbidden();
  return device.deviceId;
}

/** Called once by installed preValidation after validating the viewer and exact wire request.
 * Spend the reference before authorization and keep network waits outside the caller's transaction. */
export async function bindPromptOrigin(core: Core, req: FastifyRequest, viewer: WorkspaceViewer) {
  const id = Id.safeParse(req.headers[PROMPT_ORIGIN_HEADER]);
  if (
    !id.success ||
    bound.has(req) ||
    req.method !== "POST" ||
    req.headers.origin !== INSTALLED_WORKSPACE_ORIGIN ||
    !PromptOriginTarget.safeParse(req.url).success
  )
    throw forbidden();
  const record = await take(core, "confirmed", id.data);
  const parsed = z.object({ operationId: Id }).safeParse(req.body);
  if (
    !record ||
    !parsed.success ||
    parsed.data.operationId !== record.operationId ||
    workspaceViewerKey(viewer) !== workspaceViewerKey(record) ||
    record.intentHash !== intent(record.operationId, req.url, sha256Hex(canonicalPromptBody(req.body)))
  )
    throw forbidden();
  const binding = { record, perms: createPermissionService(core) };
  await core.db.withTenant(viewer, (tx) => current(tx, binding));
  bound.set(req, binding);
}

/** Call before taking any work-session lock, inside withTenant(tenant(req), ...).
 * An unverified client yields null. Failed or previously consumed proofs always reject.
 * This identifies the typing device only. It grants no execution or controller privileges. */
export async function consumePromptOrigin(req: FastifyRequest, tx: Tx): Promise<string | null> {
  const binding = bound.get(req);
  if (!binding && req.headers[PROMPT_ORIGIN_HEADER] === undefined) return null;
  bound.delete(req);
  if (
    !binding ||
    binding.record.challengeId !== req.headers[PROMPT_ORIGIN_HEADER] ||
    workspaceViewerKey(authOf(req)) !== workspaceViewerKey(binding.record)
  )
    throw forbidden();
  return current(tx, binding);
}
