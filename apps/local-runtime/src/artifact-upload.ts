import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import {
  RUNTIME_ARTIFACT_ROUTE,
  SessionArtifactClaimRequest,
  SessionArtifactCompleteRequest,
  SessionArtifactManifest,
  SessionArtifactPublishPayload,
  SessionArtifactUploadAuthority,
  SessionArtifactUploadInstruction,
  SessionArtifactUploadRequest,
} from "@ocw/contracts";
import type { CheckedSessionArtifact, SessionArtifactSource } from "./session-artifact.js";

const refusal = "Protected artifact upload failed";
const refused = () => new Error(refusal);

/** The request was fully written but no conclusive HTTP response arrived.
 * Reconcile through the workspace without transmitting the body again. */
export class ArtifactReplyLost extends Error {
  constructor() {
    super(refusal);
  }
}
const JSON_LIMIT = 16 * 1024;

/** Local configuration only. The trusted origin and CA are never read from an upload instruction. */
export interface ArtifactRuntimeConfig {
  serverUrl: string;
  deviceJwt(signal: AbortSignal): Promise<string>;
  ca?: Buffer;
}

export interface ArtifactUploadConfig extends ArtifactRuntimeConfig {
  authority: SessionArtifactUploadAuthority;
}

function directOnly() {
  if (
    [
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "ALL_PROXY",
      "http_proxy",
      "https_proxy",
      "all_proxy",
      "NODE_USE_ENV_PROXY",
    ].some((key) => process.env[key]) ||
    process.execArgv.includes("--use-env-proxy") ||
    process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0"
  )
    throw refused();
}

type Operation = "claim" | "upload" | "complete";

function workspaceUrl(server: string, transferId: string, operation: Operation) {
  const url = new URL(server);
  const local = url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !local) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(url.href === server || url.href === `${server}/`)
  )
    throw refused();
  url.pathname = `${url.pathname.replace(/\/$/, "")}${RUNTIME_ARTIFACT_ROUTE}/${transferId}/${operation}`;
  return url;
}

export function supportsArtifactUpload(server: string): boolean {
  try {
    directOnly();
    workspaceUrl(server, "", "claim");
    return true;
  } catch {
    return false;
  }
}

/** Neither hop follows redirects, inherits an ambient client nor buffers an unbounded reply. */
async function exchange(
  url: URL,
  method: "POST" | "PUT",
  headers: Record<string, string>,
  body: Buffer,
  signal: AbortSignal,
  ca: Buffer | undefined,
  reconcile = method === "PUT",
) {
  directOnly();
  signal.throwIfAborted();
  const transport = url.protocol === "https:" ? httpsRequest : httpRequest;
  const response = Buffer.alloc(method === "POST" ? JSON_LIMIT : 0);
  try {
    return await new Promise<unknown>((resolve, reject) => {
      const lost = () =>
        reject(reconcile && req.writableFinished && !signal.aborted ? new ArtifactReplyLost() : refused());
      const req = transport(
        url,
        {
          method,
          headers,
          signal,
          agent: false,
          rejectUnauthorized: true,
          ...(ca ? { ca } : {}),
        },
        (res) => {
          if (
            res.statusCode !== 200 ||
            !req.writableFinished ||
            Number(res.headers["content-length"]) > response.length ||
            (method === "POST" && res.headers["content-type"]?.split(";")[0] !== "application/json")
          ) {
            reject(refused());
            res.destroy();
            return;
          }
          let length = 0;
          res.on("error", lost);
          res.on("aborted", lost);
          res.on("data", (chunk: Buffer) => {
            try {
              if (chunk.length > response.length - length) {
                // destroy() can synchronously emit aborted. A malformed response is final.
                reject(refused());
                res.destroy();
                return;
              }
              chunk.copy(response, length);
              length += chunk.length;
            } finally {
              chunk.fill(0);
            }
          });
          res.once("end", () => {
            if (!res.complete || signal.aborted) {
              lost();
              return;
            }
            try {
              resolve(method === "POST" ? JSON.parse(response.toString("utf8", 0, length)) : undefined);
            } catch {
              reject(refused());
            }
          });
        },
      );
      req.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "ECONNRESET" || error.code === "EPIPE" || error.code === "ETIMEDOUT") lost();
        else reject(refused());
      });
      req.end(body);
    });
  } finally {
    response.fill(0);
  }
}

/** Only the runtime origin receives the device bearer. All exchanges use the same
 * transport limits, redirect refusal and socket-bound authorization. */
async function post(
  config: ArtifactRuntimeConfig,
  command: SessionArtifactPublishPayload,
  operation: Operation,
  request: SessionArtifactClaimRequest | SessionArtifactUploadRequest,
  signal: AbortSignal,
  assertCurrent?: () => Promise<void>,
) {
  directOnly();
  const workspace = workspaceUrl(config.serverUrl, command.transferId, operation);
  const body = Buffer.from(JSON.stringify(request));
  try {
    const jwt = await guarded(signal, () => config.deviceJwt(signal));
    if (!jwt || jwt.length > 8192 || !/^[A-Za-z0-9._~-]+$/.test(jwt)) throw refused();
    if (assertCurrent) await guarded(signal, assertCurrent);
    return await exchange(
      workspace,
      "POST",
      {
        authorization: `Bearer ${jwt}`,
        "content-type": "application/json",
        "content-length": String(body.length),
      },
      body,
      signal,
      config.ca,
      operation === "complete",
    );
  } finally {
    body.fill(0);
  }
}

export function claimSessionArtifact(
  config: ArtifactRuntimeConfig,
  command: SessionArtifactPublishPayload,
  signal: AbortSignal,
) {
  const request = SessionArtifactClaimRequest.parse(command);
  return post(config, request, "claim", request, signal);
}

export function completeSessionArtifact(
  config: ArtifactRuntimeConfig,
  source: CheckedSessionArtifact,
  attemptId: string,
) {
  return post(
    config,
    SessionArtifactPublishPayload.parse(source.command),
    "complete",
    SessionArtifactCompleteRequest.parse({ attemptId, manifest: source.manifest }),
    source.signal,
    source.assertCurrent,
  );
}

const requiredFields = [
  "X-Amz-Algorithm",
  "X-Amz-Content-Sha256",
  "X-Amz-Credential",
  "X-Amz-Date",
  "X-Amz-Expires",
  "X-Amz-Signature",
  "X-Amz-SignedHeaders",
  "x-id",
];

/** Garage validates the signature. The host checks its intended use and the shorter of both deadlines. */
function target(authority: SessionArtifactUploadAuthority, instruction: SessionArtifactUploadInstruction) {
  const url = new URL(instruction.url);
  const prefix = `${authority.storageOrigin}/${authority.bucket}/session-artifacts/staging/${authority.stagingId}?`;
  if (
    url.href !== instruction.url ||
    !instruction.url.startsWith(prefix) ||
    url.origin !== authority.storageOrigin ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    instruction.url.includes("#")
  )
    throw refused();
  const query = url.searchParams;
  if (
    query.size !== requiredFields.length ||
    requiredFields.some((field) => query.getAll(field).length !== 1) ||
    query.get("X-Amz-Algorithm") !== "AWS4-HMAC-SHA256" ||
    query.get("X-Amz-Content-Sha256") !== "UNSIGNED-PAYLOAD" ||
    query.get("X-Amz-SignedHeaders") !== "content-length;content-type;host" ||
    query.get("x-id") !== "PutObject" ||
    !/^[a-f0-9]{64}$/.test(query.get("X-Amz-Signature") ?? "")
  )
    throw refused();
  const date = query.get("X-Amz-Date") ?? "";
  const ttl = query.get("X-Amz-Expires") ?? "";
  const credential = query.get("X-Amz-Credential") ?? "";
  if (
    !/^\d{8}T\d{6}Z$/.test(date) ||
    !/^[1-9]\d{0,2}$/.test(ttl) ||
    Number(ttl) > 300 ||
    !/^[A-Za-z0-9_-]{1,128}\/\d{8}\/[A-Za-z0-9-]{1,63}\/s3\/aws4_request$/.test(credential) ||
    credential.split("/")[1] !== date.slice(0, 8)
  )
    throw refused();
  const issued = Date.parse(date.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, "$1-$2-$3T$4:$5:$6Z"));
  const deadline = issued + Number(ttl) * 1000;
  const declared = Date.parse(instruction.expiresAt);
  if (
    !Number.isFinite(issued) ||
    issued > Date.now() ||
    deadline <= Date.now() ||
    declared < deadline ||
    declared > deadline + 2000 ||
    declared > Date.parse(authority.expiresAt)
  )
    throw refused();
  return { url, deadline };
}

async function guarded<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const stopped = Promise.withResolvers<never>();
  const abort = () => stopped.reject(refused());
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([run(), stopped.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

async function encrypt(
  source: CheckedSessionArtifact,
  authority: SessionArtifactUploadAuthority,
  manifest: SessionArtifactManifest,
  key: Buffer,
  result: Buffer,
  signal: AbortSignal,
) {
  const nonce = randomBytes(12);
  result[0] = 1;
  nonce.copy(result, 1);
  const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: 16 });
  nonce.fill(0);
  cipher.setAAD(
    Buffer.from(
      JSON.stringify([
        "ocw-session-artifact",
        1,
        "aes-256-gcm",
        authority.organizationId,
        authority.sessionId,
        authority.transferId,
        manifest.sizeBytes,
        manifest.sha256,
      ]),
    ),
  );
  const digest = createHash("sha256");
  let length = 0;
  const chunks = source.body[Symbol.asyncIterator]();
  try {
    for (;;) {
      const chunk = await guarded(signal, () => chunks.next());
      if (chunk.done) break;
      const bytes = chunk.value;
      if (
        !(bytes instanceof Uint8Array) ||
        !bytes.byteLength ||
        bytes.byteLength > manifest.sizeBytes - length
      )
        throw refused();
      digest.update(bytes);
      const encrypted = cipher.update(bytes);
      encrypted.copy(result, 13 + length);
      length += encrypted.length;
      encrypted.fill(0);
    }
    if (
      length !== manifest.sizeBytes ||
      digest.digest("hex") !== manifest.sha256 ||
      cipher.final().length !== 0
    )
      throw refused();
    cipher.getAuthTag().copy(result, 13 + length);
  } finally {
    // A failed producer must release the last borrowed descriptor chunk.
    void chunks.return?.().catch(() => undefined);
  }
}

/** One current authorization, one manifest and at most one PUT. Ambiguous delivery needs a new claim. */
export function createArtifactUploader({
  serverUrl,
  deviceJwt,
  authority: input,
  ca,
}: ArtifactUploadConfig): SessionArtifactSource["upload"] {
  const grant = SessionArtifactUploadAuthority.safeParse(input).data;
  let used = false;
  return async (source) => {
    if (used) throw refused();
    used = true;
    try {
      directOnly();
      const command = SessionArtifactPublishPayload.parse(source.command);
      const manifest = SessionArtifactManifest.parse(source.manifest);
      if (
        !grant ||
        grant.sessionId !== command.sessionId ||
        grant.transferId !== command.transferId ||
        grant.policyRevision !== command.policyRevision ||
        grant.policyRevision !== manifest.policyRevision ||
        !(
          Date.now() < Date.parse(grant.expiresAt) &&
          Date.parse(grant.expiresAt) <= Date.parse(command.expiresAt)
        )
      )
        throw refused();
      const signal = AbortSignal.any([
        source.signal,
        AbortSignal.timeout(Math.max(0, Date.parse(grant.expiresAt) - Date.now())),
      ]);
      await guarded(signal, source.assertCurrent);
      const instruction = SessionArtifactUploadInstruction.parse(
        await post(
          { serverUrl, deviceJwt, ca },
          command,
          "upload",
          SessionArtifactUploadRequest.parse({ attemptId: grant.attemptId, manifest }),
          signal,
          source.assertCurrent,
        ),
      );
      if (
        instruction.sessionId !== grant.sessionId ||
        instruction.transferId !== grant.transferId ||
        instruction.attemptId !== grant.attemptId ||
        instruction.stagingId !== grant.stagingId ||
        JSON.stringify(instruction.manifest) !== JSON.stringify(manifest)
      )
        throw refused();
      const { url, deadline } = target(grant, instruction);
      const live = AbortSignal.any([signal, AbortSignal.timeout(Math.max(0, deadline - Date.now()))]);
      await guarded(live, source.assertCurrent);
      const key = Buffer.from(instruction.key, "base64");
      const body = Buffer.alloc(manifest.sizeBytes + 29);
      try {
        if (key.length !== 32 || key.toString("base64") !== instruction.key) throw refused();
        await encrypt(source, grant, manifest, key, body, live);
        key.fill(0);
        await guarded(live, source.assertCurrent);
        if (Date.now() >= deadline) throw refused();
        await exchange(url, "PUT", instruction.headers, body, live, ca);
        await guarded(live, source.assertCurrent);
        if (Date.now() >= deadline) throw refused();
      } finally {
        key.fill(0);
        body.fill(0);
      }
    } catch (error) {
      if (error instanceof ArtifactReplyLost) throw error;
      throw refused();
    }
  };
}
