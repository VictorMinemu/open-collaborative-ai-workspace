import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  inspectSessionArtifact,
  SESSION_ARTIFACT_DOCUMENT_MAX_BYTES,
  type SessionArtifactAck,
  SessionArtifactClaim,
  SessionArtifactCompletion,
  type SessionArtifactFailure,
  SessionArtifactManifest,
  SessionArtifactPublishPayload,
  SessionArtifactSourcePolicy,
  SessionFileSelection,
  sessionArtifactContentType,
} from "@ocw/contracts";
import {
  ArtifactReplyLost,
  type ArtifactRuntimeConfig,
  claimSessionArtifact,
  completeSessionArtifact,
  createArtifactUploader,
} from "./artifact-upload.js";
import type { CheckoutBinding } from "./checkout.js";
import { assertOpenSessionFile, openSessionFileForRead, SessionFileError } from "./session-files.js";
import type { SessionInventory } from "./session-inventory.js";

interface ArtifactSession {
  sessionId: string;
  cwd: string;
  files?: SessionInventory;
  checkout?: Pick<CheckoutBinding, "assertCurrent" | "physical" | "revision">;
  retiring?: Promise<void>;
}

/** The protected uploader must consume the complete input exactly once. */
export interface CheckedSessionArtifact {
  command: Readonly<SessionArtifactPublishPayload>;
  manifest: Readonly<SessionArtifactManifest>;
  signal: AbortSignal;
  body: AsyncIterable<Uint8Array>;
  assertCurrent(): Promise<void>;
}

export interface SessionArtifactSource {
  contentType: string;
  upload: (checked: CheckedSessionArtifact) => Promise<void>;
  command: SessionArtifactPublishPayload;
  selection: SessionFileSelection;
  active: () => ArtifactSession | undefined;
  signal: AbortSignal;
  authorize: (sizeBytes: number, signal: AbortSignal) => Promise<unknown>;
}

type Prepared =
  | { ok: true; manifest: Readonly<SessionArtifactManifest> }
  | { ok: false; error: SessionArtifactFailure };

class Refused extends Error {
  constructor(readonly code: SessionArtifactFailure) {
    super(code);
  }
}
function refuse(code: SessionArtifactFailure): never {
  throw new Refused(code);
}

/** A hung peer must not own the open file past a disconnect or the command deadline. */
async function pending<T>(
  signal: AbortSignal,
  work: () => Promise<T>,
  failure: SessionArtifactFailure,
): Promise<T> {
  const interrupted = Promise.withResolvers<never>();
  const abort = () => interrupted.reject(new Refused("cancelled"));
  signal.throwIfAborted();
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([work(), interrupted.promise]);
  } catch (error) {
    if (error instanceof Refused) throw error;
    refuse(failure);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

const CHUNK_BYTES = 64 * 1024;

/** Only the private, inspected snapshot can feed the encryptor. Never reopen the path.
 * Give the consumer a copy of each chunk, so it cannot touch subsequent input. */
async function uploadChecked(
  bytes: Uint8Array,
  command: Readonly<SessionArtifactPublishPayload>,
  manifest: Readonly<SessionArtifactManifest>,
  signal: AbortSignal,
  assertCurrent: () => Promise<void>,
  upload: SessionArtifactSource["upload"],
): Promise<void> {
  let started = false;
  let complete = false;
  let repeated = false;
  let borrowed: Uint8Array | undefined;
  let finished = false;
  const body: AsyncIterable<Uint8Array> = {
    async *[Symbol.asyncIterator]() {
      if (started) {
        repeated = true;
        refuse("transfer_failed");
      }
      started = true;
      const hash = createHash("sha256");
      for (let i = 0; i < bytes.byteLength; i += CHUNK_BYTES) {
        await assertCurrent();
        if (finished || signal.aborted) refuse("cancelled");
        const chunk = Uint8Array.from(bytes.subarray(i, i + CHUNK_BYTES));
        borrowed = chunk;
        try {
          yield chunk;
          hash.update(chunk);
        } finally {
          chunk.fill(0);
          borrowed = undefined;
        }
      }
      await assertCurrent();
      if (hash.digest("hex") !== manifest.sha256) refuse("verification_failed");
      complete = true;
    },
  };
  try {
    await pending(
      signal,
      () => upload({ command, manifest, signal, body, assertCurrent }),
      "transfer_failed",
    );
    if (!complete || repeated) refuse("transfer_failed");
  } finally {
    finished = true;
    borrowed?.fill(0);
  }
}

/** Called only with an explicitly claimed host selection on the original authenticated link. */
export async function prepareSessionArtifact(input: SessionArtifactSource): Promise<Prepared> {
  const life = new AbortController();
  let deadline = Number.POSITIVE_INFINITY;
  let timeout: AbortSignal | undefined;
  const { authorize, upload, contentType } = input;
  try {
    const command = SessionArtifactPublishPayload.safeParse(input.command).data;
    const selection = SessionFileSelection.safeParse(input.selection).data;
    const session = input.active();
    if (!command || !selection || !session?.files || !session.checkout || session.retiring)
      refuse("unavailable");
    const { files, checkout, cwd } = session;
    // The reservation records a physical directory identity. assertCurrent checks it
    // against the filesystem and matchesOpenFile binds the path to this exact lease.
    const physical = checkout.physical.cwd;
    if (
      command.sessionId !== session.sessionId ||
      command.checkoutGeneration !== files.generation ||
      command.selectionIdentity !== selection.identity
    )
      refuse("source_changed");
    deadline = Math.min(Date.parse(command.expiresAt), Date.parse(selection.expiresAt));
    if (deadline <= Date.now()) refuse("expired");
    timeout = AbortSignal.timeout(Math.max(0, deadline - Date.now()));
    let signal = AbortSignal.any([input.signal, timeout, life.signal]);
    const current = () =>
      input.active() === session &&
      !session.retiring &&
      session.checkout === checkout &&
      session.files === files &&
      session.sessionId === command.sessionId &&
      session.cwd === cwd &&
      checkout.physical.cwd === physical &&
      command.checkoutGeneration === files.generation;
    function guard() {
      if (timeout?.aborted || Date.now() >= deadline) refuse("expired");
      if (signal.aborted) refuse("cancelled");
      if (!current()) refuse("unavailable");
    }
    const validate = async () => {
      guard();
      const checked = await files.lookup({ kind: "validate", selection }, signal, current);
      guard();
      if (!checked.ok || checked.files.length !== 1 || checked.files[0]?.identity !== selection.identity)
        refuse("source_changed");
    };
    await validate();
    guard();
    const { handle, size } = await openSessionFileForRead(
      cwd,
      selection.path,
      SESSION_ARTIFACT_DOCUMENT_MAX_BYTES,
    );
    try {
      const recheck = async () => {
        guard();
        await checkout.assertCurrent();
        guard();
        await assertOpenSessionFile(cwd, selection.path, handle, (info) => {
          guard();
          return (
            files.matchesOpenFile(cwd, checkout, selection, info) &&
            info.size === BigInt(size) &&
            (process.platform === "win32" || (info.mode & 0o111n) === 0n)
          );
        });
        guard();
      };
      await recheck();
      guard();
      const decision = await pending(signal, () => authorize(size, signal), "access_denied");
      guard();
      const policy = SessionArtifactSourcePolicy.safeParse(decision).data;
      if (!policy) refuse("access_denied");
      if (policy.mode === "disabled") refuse("storage_disabled");
      if (
        policy.policyRevision !== command.policyRevision ||
        policy.transferId !== command.transferId ||
        policy.sessionId !== command.sessionId ||
        policy.checkoutGeneration !== command.checkoutGeneration ||
        policy.selectionIdentity !== selection.identity ||
        Date.parse(policy.expiresAt) > Date.parse(command.expiresAt)
      )
        refuse("policy_changed");
      deadline = Math.min(deadline, Date.parse(policy.expiresAt));
      timeout = AbortSignal.timeout(Math.max(0, deadline - Date.now()));
      signal = AbortSignal.any([signal, timeout]);
      if (size > policy.maxBytes) refuse("too_large");
      await validate();
      await recheck();
      const bytes = Buffer.alloc(size);
      try {
        let offset = 0;
        while (offset < size) {
          guard();
          const { bytesRead } = await handle.read(
            bytes,
            offset,
            Math.min(size - offset, CHUNK_BYTES),
            offset,
          );
          await recheck();
          if (!bytesRead) refuse("source_changed");
          offset += bytesRead;
        }
        guard();
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        await recheck();
        const inspection = inspectSessionArtifact(selection.path, contentType, bytes);
        if (!inspection.ok) refuse(inspection.error);
        const manifest = Object.freeze(
          SessionArtifactManifest.parse({
            sizeBytes: size,
            sha256,
            policyRevision: command.policyRevision,
            contentType: inspection.contentType,
            checks: "passed",
          }),
        );
        // The uploader may await its signed instructions before pulling the first byte.
        // Re-evaluate eligibility on demand, including ignore rules and host retirement.
        const assertCurrent = async () => {
          try {
            await validate();
            await recheck();
          } catch (error) {
            if (error instanceof Refused) throw error;
            refuse("source_changed");
          }
        };
        await assertCurrent();
        guard();
        await uploadChecked(bytes, Object.freeze(command), manifest, signal, assertCurrent, upload);
        await assertCurrent();
        guard();
        return { ok: true, manifest };
      } finally {
        bytes.fill(0);
      }
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (timeout?.aborted || Date.now() >= deadline) return { ok: false, error: "expired" };
    if (input.signal.aborted) return { ok: false, error: "cancelled" };
    if (error instanceof Refused) return { ok: false, error: error.code };
    if (error instanceof SessionFileError && error.code === "too_large")
      return { ok: false, error: "too_large" };
    return { ok: false, error: "source_changed" };
  } finally {
    life.abort();
  }
}

export interface ArtifactPublication {
  runtime: ArtifactRuntimeConfig;
  command: SessionArtifactPublishPayload;
  organizationId: string;
  active: SessionArtifactSource["active"];
  signal: AbortSignal;
  previous?: { digest: string; receiptId?: string };
  onObservation?: (digest: string) => void;
}

/** Each claim comes from the configured workspace under the current device credential.
 * The command deliberately carries no path. Obtain it before opening the selection,
 * then recheck the same decision with the descriptor held and before hashing. */
export async function publishSessionArtifact(input: ArtifactPublication): Promise<SessionArtifactAck> {
  const { command, organizationId, runtime, active } = input;
  const commandId = command.transferId;
  const failure = (error: SessionArtifactFailure): SessionArtifactAck => ({
    type: "ack",
    commandId,
    ok: false,
    error,
  });
  let deadline = Date.parse(command.expiresAt);
  try {
    const signal = AbortSignal.any([input.signal, AbortSignal.timeout(Math.max(0, deadline - Date.now()))]);
    const claim = async (live: AbortSignal) => {
      const response = await pending(
        live,
        () => claimSessionArtifact(runtime, command, live),
        "access_denied",
      );
      const current = SessionArtifactClaim.safeParse(response).data;
      if (!current || current.authority.organizationId !== organizationId) refuse("access_denied");
      const { maxBytes, mode, ...echo } = current.policy;
      if (!isDeepStrictEqual(echo, command)) refuse("policy_changed");
      if (Date.parse(current.authority.expiresAt) <= Date.now()) refuse("expired");
      return current;
    };
    const initial = await claim(signal);
    const { authority, selection } = initial;
    deadline = Date.parse(authority.expiresAt);
    const contentType = sessionArtifactContentType(selection.path);
    if (!contentType) refuse("unsafe_content");
    let receiptId: string | undefined;
    const result = await prepareSessionArtifact({
      command,
      selection,
      contentType,
      active,
      signal: AbortSignal.any([signal, AbortSignal.timeout(Math.max(0, deadline - Date.now()))]),
      authorize: async (_size, live) => {
        if (!isDeepStrictEqual(await claim(live), initial)) refuse("policy_changed");
        return initial.policy;
      },
      upload: async (source) => {
        const { manifest } = source;
        const digest = createHash("sha256")
          .update(JSON.stringify([initial.operationId, selection, initial.policy, authority, manifest]))
          .digest("hex");
        if (input.previous && digest !== input.previous.digest) refuse("verification_failed");
        input.onObservation?.(digest);

        // A transitioned attempt can only be completed against the exact bytes
        // already observed by the workspace. Never obtain another staging key.
        const progress = async () => {
          await source.assertCurrent();
          const next = await claim(source.signal);
          if (
            next.state === "claimed" ||
            !isDeepStrictEqual(next.manifest, manifest) ||
            !isDeepStrictEqual(next.authority, authority) ||
            !isDeepStrictEqual(next.policy, initial.policy) ||
            !isDeepStrictEqual(next.selection, selection) ||
            next.operationId !== initial.operationId
          )
            refuse("verification_failed");
          return next;
        };
        let expected = input.previous?.receiptId;
        if (initial.state === "claimed") {
          if (input.previous) refuse("verification_failed");
          try {
            await createArtifactUploader({ ...runtime, authority })(source);
          } catch (error) {
            if (!(error instanceof ArtifactReplyLost)) throw error;
            const next = await progress();
            if (next.state === "verified") expected = next.receiptId;
          }
        } else {
          if (!isDeepStrictEqual(initial.manifest, manifest)) refuse("verification_failed");
          // Exercise the same one-shot digest and identity guards without writing a body.
          for await (const _chunk of source.body) source.signal.throwIfAborted();
          if (initial.state === "verified") {
            if (expected && initial.receiptId !== expected) refuse("verification_failed");
            expected = initial.receiptId;
          } else if (expected) refuse("verification_failed");
        }
        if (!expected) {
          await source.assertCurrent();
          try {
            const response = await completeSessionArtifact(runtime, source, authority.attemptId);
            const confirmed = SessionArtifactCompletion.safeParse(response).data;
            if (
              !confirmed ||
              confirmed.transferId !== commandId ||
              confirmed.attemptId !== authority.attemptId
            )
              refuse("verification_failed");
            expected = confirmed.receiptId;
          } catch (error) {
            if (!(error instanceof ArtifactReplyLost)) refuse("verification_failed");
          }
        }
        const verified = await progress();
        if (verified.state !== "verified" || (expected && verified.receiptId !== expected))
          refuse("verification_failed");
        receiptId = verified.receiptId;
      },
    });
    if (Date.now() >= deadline) return failure("expired");
    if (!result.ok) return failure(result.error);
    if (!receiptId || input.signal.aborted || !active()) return failure("unavailable");
    return { type: "ack", commandId, ok: true, artifactReceipt: { transferId: commandId, receiptId } };
  } catch (error) {
    if (Date.now() >= deadline) return failure("expired");
    if (input.signal.aborted) return failure("cancelled");
    return failure(error instanceof Refused ? error.code : "transfer_failed");
  }
}
