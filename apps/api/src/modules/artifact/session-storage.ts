import { createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { Id } from "@ocw/contracts";
import { z } from "zod";
import { AttachmentMaxBytes } from "../../config/env";
import type { SecretStore } from "../../lib/secret-store";
import { createObjectStorage, type ObjectStorageEnv, readExactObject } from "./storage";

// ADR-0095. The host writes a version byte, a 96-bit nonce, the encrypted bytes and a full GCM tag.
const VERSION = 1;
const NONCE = 12;
const TAG = 16;
const OVERHEAD = 1 + NONCE + TAG;
const KEY_BYTES = 32;
const CONTENT_TYPE = "application/octet-stream";
const unavailable = () => new Error("Protected session artifact unavailable");

const Scope = z.strictObject({
  organizationId: Id,
  sessionId: Id,
  transferId: Id,
  sizeBytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export type SessionArtifactScope = z.infer<typeof Scope>;

const Staging = z.strictObject({ kind: z.literal("staging"), id: Id, keyRef: Id });
export type SessionArtifactStaging = z.infer<typeof Staging>;
const Candidate = z.strictObject({ kind: z.literal("candidate"), id: Id, stagingId: Id, keyRef: Id });
export type SessionArtifactCandidate = z.infer<typeof Candidate>;

type ArtifactObject = SessionArtifactStaging | SessionArtifactCandidate;
export function objectKey({ kind, id }: Pick<ArtifactObject, "kind" | "id">) {
  return `session-artifacts/${kind}/${id}`;
}

export interface SessionArtifactPut {
  url: string;
  expiresAt: string;
  headers: { "content-type": typeof CONTENT_TYPE; "content-length": string };
}

/** Only the key owner has access to the root. Each get returns a fresh, caller-owned buffer. */
export interface SessionArtifactKeys {
  put(aad: string, key: Buffer): Promise<string>;
  get(aad: string, keyRef: string): Promise<Buffer>;
}

interface StorageOptions {
  mode: "enabled" | "encrypted_only" | "disabled";
  maxBytes: number;
  keys?: SessionArtifactKeys;
}

export function sessionArtifactAad(scope: SessionArtifactScope) {
  return JSON.stringify([
    "ocw-session-artifact",
    VERSION,
    "aes-256-gcm",
    scope.organizationId,
    scope.sessionId,
    scope.transferId,
    scope.sizeBytes,
    scope.sha256,
  ]);
}

export function sessionArtifactKeyAad(scope: SessionArtifactScope, stagingId: string) {
  return `session_artifact_key:${stagingId}:${sessionArtifactAad(scope)}`;
}

/** Validate the sealed-key domain before any secret service operation. */
export function artifactKeyOrganization(aad: string) {
  const prefix = "session_artifact_key:";
  if (!aad.startsWith(prefix) || aad.length > 512) throw unavailable();
  const stage = Id.parse(aad.slice(prefix.length, prefix.length + 36));
  const [, , , organizationId, sessionId, transferId, sizeBytes, sha256] = JSON.parse(
    aad.slice(prefix.length + 37),
  );
  const scope = Scope.parse({ organizationId, sessionId, transferId, sizeBytes, sha256 });
  if (sessionArtifactKeyAad(scope, stage) !== aad) throw unavailable();
  return scope.organizationId;
}

function protectedOrigin(raw: string | null, internal = false) {
  if (!raw) return null;
  const url = URL.parse(raw);
  if (!url || (raw !== url.origin && raw !== `${url.origin}/`)) return null;
  if (url.protocol === "https:") return url.origin;
  if (
    internal &&
    url.protocol === "http:" &&
    (url.host === "garage:3900" || ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
  )
    return url.origin;
  return null;
}

function authenticate(scope: SessionArtifactScope, key: Buffer, body: Uint8Array) {
  if (body.byteLength !== scope.sizeBytes + OVERHEAD || body[0] !== VERSION) throw unavailable();
  const decrypt = createDecipheriv("aes-256-gcm", key, body.subarray(1, 1 + NONCE), { authTagLength: TAG });
  decrypt.setAAD(Buffer.from(sessionArtifactAad(scope)));
  decrypt.setAuthTag(body.subarray(-TAG));
  const plain = decrypt.update(body.subarray(1 + NONCE, -TAG));
  try {
    if (
      decrypt.final().length !== 0 ||
      plain.length !== scope.sizeBytes ||
      createHash("sha256").update(plain).digest("hex") !== scope.sha256
    )
      throw unavailable();
    return plain;
  } catch {
    plain.fill(0);
    throw unavailable();
  }
}

/** The SDK, proxy and key provider can include sensitive details in errors. */
async function protectedCall<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch {
    throw unavailable();
  }
}

/** No ambient enablement or reader URL. A caller must first establish the live session authority. */
export function createSessionArtifactStorage(
  env: ObjectStorageEnv,
  secrets: SecretStore,
  options?: StorageOptions,
) {
  const origin = protectedOrigin(env.OCW_S3_PUBLIC_URL);
  if (
    (options?.mode !== "enabled" && options?.mode !== "encrypted_only") ||
    !options.keys ||
    !Number.isSafeInteger(options.maxBytes) ||
    !AttachmentMaxBytes.safeParse(options.maxBytes).success ||
    !origin ||
    !protectedOrigin(env.OCW_S3_ENDPOINT, true)
  )
    return null;
  const storage = createObjectStorage(env, secrets);
  if (!storage) return null;
  const objects = storage;
  const keys = options.keys;
  const maxBytes = options.maxBytes;

  function checked(input: SessionArtifactScope) {
    const scope = Scope.parse(input);
    if (scope.sizeBytes > maxBytes) throw unavailable();
    return scope;
  }

  async function withKey<T>(
    scope: SessionArtifactScope,
    record: ArtifactObject,
    use: (key: Buffer) => Promise<T>,
  ) {
    const stagingId = record.kind === "staging" ? record.id : record.stagingId;
    const key = await keys.get(sessionArtifactKeyAad(scope, stagingId), record.keyRef);
    if (!Buffer.isBuffer(key)) throw unavailable();
    try {
      if (key.length !== KEY_BYTES) throw unavailable();
      return await use(key);
    } finally {
      key.fill(0);
    }
  }

  async function verified(
    scope: SessionArtifactScope,
    candidate: SessionArtifactCandidate,
    key: Buffer,
    signal?: AbortSignal,
  ) {
    const stream = await objects.stream(objectKey(candidate), signal);
    const body = await readExactObject(stream, scope.sizeBytes + OVERHEAD, signal);
    return authenticate(scope, key, body);
  }

  function read(input: SessionArtifactScope, record: SessionArtifactCandidate, signal?: AbortSignal) {
    return protectedCall(async () => {
      const scope = checked(input);
      const candidate = Candidate.parse(record);
      return withKey(scope, candidate, (key) => verified(scope, candidate, key, signal));
    });
  }

  return {
    /** Persist this owner record before issuing any instruction to a host. */
    prepare(input: SessionArtifactScope, stagingId?: string): Promise<SessionArtifactStaging> {
      return protectedCall(async () => {
        const scope = checked(input);
        const id = Id.parse(stagingId === undefined ? randomUUID() : stagingId);
        const key = randomBytes(KEY_BYTES);
        try {
          const keyRef = await keys.put(sessionArtifactKeyAad(scope, id), key);
          return Staging.parse({ kind: "staging", id, keyRef });
        } finally {
          key.fill(0);
        }
      });
    },

    /** Only an authenticated runtime response consumes this transient, attempt-specific key. */
    issue(
      input: SessionArtifactScope,
      record: SessionArtifactStaging,
      ttlSeconds: number,
      deliver: (put: SessionArtifactPut, key: Buffer) => Promise<void>,
    ) {
      return protectedCall(async () => {
        if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 300) throw unavailable();
        const scope = checked(input);
        const stage = Staging.parse(record);
        return withKey(scope, stage, async (key) => {
          const length = scope.sizeBytes + OVERHEAD;
          const { url, expiresAt } = await objects.presignPut(
            objectKey(stage),
            CONTENT_TYPE,
            length,
            ttlSeconds,
          );
          const signed = new URL(url);
          if (
            signed.origin !== origin ||
            signed.searchParams.get("X-Amz-SignedHeaders") !== "content-length;content-type;host"
          )
            throw unavailable();
          await deliver(
            {
              url,
              expiresAt,
              headers: {
                "content-type": CONTENT_TYPE,
                "content-length": String(length),
              },
            },
            key,
          );
        });
      });
    },

    /** Reserve the server-only destination durably before any external I/O. Never read staging. */
    freeze(
      input: SessionArtifactScope,
      record: SessionArtifactStaging,
      reserve: (candidate: SessionArtifactCandidate) => Promise<void>,
      candidateId?: string,
      signal?: AbortSignal,
    ) {
      return protectedCall(async () => {
        const scope = checked(input);
        const stage = Staging.parse(record);
        return withKey(scope, stage, async (key) => {
          const id = Id.parse(candidateId === undefined ? randomUUID() : candidateId);
          if (id.toLowerCase() === stage.id.toLowerCase()) throw unavailable();
          const candidate = Object.freeze({
            kind: "candidate" as const,
            id,
            stagingId: stage.id,
            keyRef: stage.keyRef,
          });
          await reserve(candidate);
          const dest = objectKey(candidate);
          try {
            signal?.throwIfAborted();
            await objects.copy(objectKey(stage), dest, CONTENT_TYPE, signal);
            const plain = await verified(scope, candidate, key, signal);
            plain.fill(0);
            return candidate;
          } catch {
            // The durable reservation survives a failed best-effort deletion for a later retry.
            if (!signal?.aborted) await objects.remove([dest], signal).catch(() => undefined);
            throw unavailable();
          }
        });
      });
    },

    read,
    readRange(
      input: SessionArtifactScope,
      record: SessionArtifactCandidate,
      offset: number,
      length: number,
      signal?: AbortSignal,
    ) {
      return protectedCall(async () => {
        const scope = checked(input);
        if (
          !Number.isSafeInteger(offset) ||
          offset < 0 ||
          !Number.isSafeInteger(length) ||
          length < 1 ||
          length > scope.sizeBytes - offset
        )
          throw unavailable();
        const plain = await read(scope, record, signal);
        try {
          return Buffer.from(plain.subarray(offset, offset + length));
        } finally {
          plain.fill(0);
        }
      });
    },

    /** Object cleanup remains possible after key loss. The owner retires the shared key separately. */
    remove(record: ArtifactObject) {
      return protectedCall(async () => {
        const target = record.kind === "staging" ? Staging.parse(record) : Candidate.parse(record);
        await objects.remove([objectKey(target)]);
      });
    },
  };
}
