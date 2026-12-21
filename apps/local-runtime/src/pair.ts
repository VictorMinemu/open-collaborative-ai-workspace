// RFC 8628. The one-use bootstrap grant can only activate the exact protected key the owner reviewed.
import {
  DEVICE_CODE_GRANT_TYPE,
  DEVICE_GRANT_SECONDS,
  DeviceEnrollmentChallenge,
  DeviceExchangeChallenge,
  DeviceGrantApprovalExpired,
  DeviceGrantBinding,
  DeviceGrantCompletion,
  DeviceGrantError,
  DeviceGrantRecoveryCompletion,
  DeviceGrantRecoveryRequest,
  DeviceGrantStartRequest,
  DeviceGrantStartResponse,
  DeviceGrantTokenRequest,
  DeviceGrantTokenResponse,
  DeviceRecoveryChallenge,
  DeviceRotationChallenge,
  DeviceRotationProof,
  isLiveDeviceChallenge,
  PAIRING_SLOW_DOWN_STEP_SECONDS,
  PAIRING_TTL_SECONDS,
} from "@ocw/contracts";
import { z } from "zod";
import {
  exchangeDeviceKey,
  type ProtectedDeviceProvider,
  type ServiceKeyContext,
  serviceDeviceKeys,
} from "./device-key-store.js";
import type { DeviceSigner } from "./device-signer.js";
import {
  type EnrollResult,
  normalizeServerUrl,
  platformOf,
  proposedDeviceName,
  readEnrollment,
  saveEnrollment,
} from "./enroll.js";
import { RUNTIME_VERSION } from "./version.js";

const PROTECTED =
  "A protected device key is required. Unlock the key store or contact your service administrator.";
const UPGRADE = "Protected pairing is unavailable. Upgrade the workspace and runtime, then retry.";
const REFUSED = "The workspace refused this pairing. Start again and compare the machine and key checksum.";
const RECOVER = "Could not recover the pairing. Unlock the same key and retry on this machine.";
const CLIENT_ID = "ocw-runtime";
const LEGACY_UNREACHABLE = "Could not reach the workspace. Check the server URL and retry.";

/** ADR-0104 transition mode: this runtime has no protected signer, so a new pairing uses v0.6.8's token flow. */
class LegacyFallback extends Error {}

export interface PairingAuthority {
  context: ServiceKeyContext;
  provider: ProtectedDeviceProvider;
  /** Only a positive report from the trusted provider can authorize starting a lost-key request. */
  keyStatus?: () => Promise<"present" | "locked" | "lost">;
}

type ResolveAuthority = (input: {
  home: string;
  origin: string;
  reference?: string;
}) => Promise<PairingAuthority>;
let supervisor: ResolveAuthority | undefined;
/** The supervisor installs this before calling the CLI. Never resolve providers from user configuration. */
export function registerPairingAuthority(resolve: ResolveAuthority) {
  if (supervisor) throw new Error(PROTECTED);
  supervisor = resolve;
}

export function pairingAuthorityRegistered() {
  return supervisor !== undefined;
}

/** Resolve a saved public reference through the same supervisor used for enrollment. Only a
 * legacy self-upgrade (ADR-0110) resolves without one, to create its first key. */
export async function resolvePairingAuthority(input: Parameters<ResolveAuthority>[0]) {
  return supervisor?.(input);
}

export const PAIRING_DENIED_MESSAGE = "The pairing was denied in Settings › Devices.";
export const PAIRING_EXPIRED_MESSAGE = "The code expired. Run the command again.";
export const PAIRING_CANCELLED_MESSAGE = "Pairing cancelled.";

/** The pairing ended without a device: denied, expired, or the start was refused or not understood. */
export class PairingError extends Error {
  constructor(
    message: string,
    readonly reason: "denied" | "expired" | "refused",
  ) {
    super(message);
    this.name = "PairingError";
  }
}

/** The person cancelled (Ctrl-C): nothing was written. The CLI exits 130. */
export class PairingCancelledError extends Error {
  constructor() {
    super(PAIRING_CANCELLED_MESSAGE);
    this.name = "PairingCancelledError";
  }
}

export interface PairOptions {
  /** Issued to the owner. Sent once, only to start a new device review. */
  typedCode?: string;
  authority?: PairingAuthority;
  intent?: DeviceGrantStartRequest["intent"];
  /** Only public settings are saved here. */
  home: string;
  /** The workspace API (a path prefix is kept). */
  serverUrl: string;
  /** The proposed device name (the hostname by default); the approver may change it. */
  name?: string;
  fetchFn?: typeof fetch;
  /** Waits `ms`; rejects with `PairingCancelledError` when `signal` aborts. Injected by tests (a virtual clock). */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** The clock the expiry is measured with (ms). */
  now?: () => number;
  /** Aborting it cancels the pairing (Ctrl-C in the CLI). */
  signal?: AbortSignal;
  /** One line of what the person reads (stdout by default). */
  out?: (line: string) => void;
  /** One warning line (stderr by default). */
  warn?: (line: string) => void;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new PairingCancelledError());
    const onAbort = () => {
      clearTimeout(timer);
      reject(new PairingCancelledError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function requirePairing(value: unknown, message = REFUSED): asserts value {
  if (!value) throw new PairingError(message, "refused");
}

function safeUrl(raw: string) {
  const url = new URL(raw);
  requirePairing(
    !url.username &&
      !url.password &&
      !url.hash &&
      DeviceExchangeChallenge.shape.origin.safeParse(url.origin).success,
  );
  return url;
}

function displayLinks(start: DeviceGrantStartResponse) {
  const web = safeUrl(start.verification_uri).origin;
  requirePairing(start.verification_uri === `${web}/settings/devices?add=server`);
  if (start.verification_uri_complete !== undefined) {
    requirePairing(start.verification_uri_complete === `${web}/settings/devices?pair=${start.user_code}`);
  }
  return web;
}

type Reply = { status: number; body: unknown };
type Transport = ReturnType<typeof transport>;

export type PairingReview = { userCode: string; fingerprint: string; expiresAt: number };
type GrantOptions = Pick<PairOptions, "now" | "sleep" | "fetchFn" | "out" | "signal" | "typedCode"> & {
  webOrigin?: string;
  onReview?: (review: PairingReview) => void;
};

function transport(options: GrantOptions, server: string) {
  const clock = options.now ?? Date.now;
  const check = (deadline = Number.POSITIVE_INFINITY) => {
    if (options.signal?.aborted) throw new PairingCancelledError();
    if (clock() >= deadline) throw new PairingError(PAIRING_EXPIRED_MESSAGE, "expired");
  };
  async function post(
    path: string,
    body: URLSearchParams | string,
    deadline?: number,
    bootstrap?: string,
    operation: "pairings" | "rotate" | "enroll" | "legacy-upgrade" = "pairings",
  ): Promise<Reply> {
    check(deadline);
    const timeout = AbortSignal.timeout(
      deadline === undefined ? 15000 : Math.max(1, Math.min(15000, deadline - clock())),
    );
    const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
    const response = await (options.fetchFn ?? fetch)(`${server}/api/v1/devices/${operation}${path}`, {
      method: "POST",
      redirect: "error",
      signal,
      credentials: "omit",
      cache: "no-store",
      headers: {
        "content-type": typeof body === "string" ? "application/json" : "application/x-www-form-urlencoded",
        ...(bootstrap ? { authorization: `Bearer ${bootstrap}` } : {}),
      },
      body,
    });
    const parsed: unknown = await response.json().catch(() => null);
    check(deadline);
    return { status: response.status, body: parsed };
  }
  const rotation = (path: "" | "/challenge", body: unknown, token: string, deadline?: number) =>
    post(path, JSON.stringify(body), deadline, token, "rotate");
  return { check, clock, post, rotation };
}

async function waitForOwner(
  options: GrantOptions,
  http: Transport,
  request: DeviceGrantStartRequest,
  fingerprint: string,
  previousGeneration?: number,
) {
  const startedAt = http.clock();
  const code = options.typedCode;
  requirePairing(code === undefined || request.intent === "new");
  const startRequest =
    code === undefined
      ? http.post("", new URLSearchParams(request))
      : http.post("", JSON.stringify({ ...request, code }), undefined, undefined, "enroll");
  const first = await startRequest.catch(() => {
    http.check();
    throw new PairingError("Could not start pairing. Check the workspace URL and try again.", "refused");
  });
  if (code !== undefined && (first.status === 400 || first.status === 410))
    throw new PairingError("This code is unavailable. Create a new code in Settings › Devices.", "refused");
  const response = DeviceGrantStartResponse.safeParse(
    first.body && typeof first.body === "object" ? { interval: 5, ...first.body } : null,
  );
  requirePairing((first.status === 200 || first.status === 201) && response.success, UPGRADE);
  const start = response.data;
  const web = displayLinks(start);
  requirePairing(!options.webOrigin || web === options.webOrigin);
  const deadline = startedAt + start.expires_in * 1000;
  http.check(deadline);
  options.onReview?.({ userCode: start.user_code, fingerprint, expiresAt: deadline });
  const out = options.out ?? ((line) => process.stdout.write(`${line}\n`));
  out(`Open ${start.verification_uri} in your browser.`);
  if (start.verification_uri_complete) out(`Direct link ${start.verification_uri_complete}`);
  out(`User code ${start.user_code}`);
  out(`Machine ${request.name} (${request.platform})`);
  if (request.intent !== "new")
    out(
      (request.intent === "upgrade" ? "Upgrade device " : "Replace lost key on device ") + request.device_id,
    );
  if (request.intent === "replace_lost_key" && previousGeneration)
    out(`Change from generation ${previousGeneration} to generation ${previousGeneration + 1}.`);
  out("Approve it in Settings › Devices if the code and machine match.");
  out(`Key checksum ${fingerprint} (optional extra check)`);
  out(`Waiting for approval. The code expires in ${Math.ceil(start.expires_in / 60)} minutes.`);
  let delay = start.interval * 1000;
  const payload = DeviceGrantTokenRequest.parse({
    client_id: request.client_id,
    device_code: start.device_code,
    grant_type: DEVICE_CODE_GRANT_TYPE,
  });
  for (;;) {
    http.check(deadline);
    await (options.sleep ?? defaultSleep)(Math.min(deadline - http.clock(), delay), options.signal);
    http.check(deadline);
    let reply: Reply;
    try {
      reply = await http.post("/token", new URLSearchParams(payload), deadline);
    } catch (error) {
      http.check(deadline);
      if (error instanceof PairingError || error instanceof PairingCancelledError) throw error;
      if (error instanceof Error && error.name === "TimeoutError") delay *= 2;
      continue;
    }
    if (reply.status === 200) {
      const token = DeviceGrantTokenResponse.safeParse(reply.body);
      requirePairing(token.success, UPGRADE);
      return {
        token: token.data,
        web,
        deadline: Math.min(
          deadline,
          http.clock() + token.data.expires_in * 1000,
          token.data.challenge.expiresAt,
        ),
      };
    }
    const error = DeviceGrantError.safeParse(reply.body);
    const code = error.success ? error.data.error : null;
    if (code === "access_denied") throw new PairingError(PAIRING_DENIED_MESSAGE, "denied");
    if (code === "expired_token") throw new PairingError(PAIRING_EXPIRED_MESSAGE, "expired");
    if (code === "slow_down" || reply.status === 429) {
      delay += PAIRING_SLOW_DOWN_STEP_SECONDS * 1000;
      continue;
    }
    if (
      code === "authorization_pending" ||
      code === "temporarily_unavailable" ||
      (!code && reply.status >= 500)
    )
      continue;
    throw new PairingError(REFUSED, "refused");
  }
}

function checkBinding(reply: Reply, expected: DeviceGrantRecoveryRequest) {
  const result = DeviceGrantBinding.safeParse(reply.body);
  requirePairing(reply.status === 200 && result.success);
  const binding = result.data;
  requirePairing(
    binding.deviceId === expected.deviceId &&
      binding.organizationId === expected.organizationId &&
      binding.generation === expected.generation &&
      binding.recoveryId === expected.approvalId,
  );
  return binding;
}

type PendingApproval = {
  intent: DeviceGrantStartRequest["intent"];
  release: (expected: DeviceGrantRecoveryRequest) => Promise<void>;
};

class ExpiredApproval extends PairingError {
  constructor() {
    super("The approval expired before activation. Request a new code for another owner review.", "expired");
  }
}

/** A timeout after sending the proof is ambiguous. Only a fresh, read-only proof can recover that binding. */
async function recover(
  http: Transport,
  origin: string,
  signer: DeviceSigner,
  expected: DeviceGrantRecoveryRequest,
  clientId = CLIENT_ID,
  retry?: "rotation" | PendingApproval,
) {
  try {
    requirePairing(signer.fingerprint === expected.fingerprint && expected.clientId === clientId);
    const reply = await http.post("/recover/challenge", JSON.stringify(expected));
    const challenge = DeviceRecoveryChallenge.parse(reply.body);
    requirePairing(
      reply.status === 200 &&
        challenge.origin === origin &&
        Object.entries(expected).every(
          ([field, value]) => challenge[field as keyof DeviceGrantRecoveryRequest] === value,
        ),
    );
    const proof = signer.signRecovery(challenge, http.clock());
    const request = DeviceGrantRecoveryCompletion.parse({
      challengeId: challenge.challengeId,
      proof,
      publicKey: signer.publicKey,
    });
    const response = await http.post("/recover", JSON.stringify(request), challenge.expiresAt);
    if (typeof retry === "object" && response.status === 409) {
      const expired = DeviceGrantApprovalExpired.parse(response.body);
      requirePairing(
        expired.approvalId === expected.approvalId &&
          expired.challengeId === challenge.challengeId &&
          expired.intent === retry.intent,
      );
      await retry.release(expected);
      throw new ExpiredApproval();
    }
    if (
      retry === "rotation" &&
      response.status === 400 &&
      DeviceGrantError.safeParse(response.body).data?.error === "invalid_grant"
    )
      throw new NoCommittedBinding();
    return checkBinding(response, expected);
  } catch (error) {
    if (error instanceof NoCommittedBinding || error instanceof ExpiredApproval) throw error;
    http.check();
    const message =
      typeof retry === "object"
        ? `${RECOVER} If pairing was interrupted, wait up to ${PAIRING_TTL_SECONDS / 60} minutes for the approval to expire, then try recovery again.`
        : RECOVER;
    throw new PairingError(message, "refused");
  }
}

type Candidate = { signer: DeviceSigner; recovery?: DeviceGrantRecoveryRequest | undefined };
type KeyTransport = Pick<PairOptions, "fetchFn" | "now" | "signal" | "serverUrl">;

/** Never promote on the completion reply alone. Exchange with the saved
 * candidate, ensuring the server now recognizes exactly this new identity. */
export async function confirmDeviceKey(
  options: KeyTransport,
  candidate: Candidate,
  binding: DeviceGrantBinding,
) {
  const { recovery, signer } = candidate;
  requirePairing(recovery && signer.fingerprint === recovery.fingerprint, PROTECTED);
  checkBinding({ status: 200, body: binding }, recovery);
  await exchangeDeviceKey(
    { serverUrl: options.serverUrl, deviceId: binding.deviceId },
    { active: async () => ({ recovery, signer }) },
    options.signal ?? new AbortController().signal,
    { fetchFn: options.fetchFn, now: options.now },
  );
}

class NoCommittedBinding extends PairingError {
  constructor() {
    super(RECOVER, "refused");
  }
}

/** The server supplies all identity fields. Recheck them against protected
 * metadata before asking either signer to authorize the rotation. */
export async function rotateWithCandidate(
  options: KeyTransport & {
    active: DeviceGrantRecoveryRequest;
    openCurrent: () => Promise<DeviceSigner>;
    candidate: Candidate;
    recoveryOnly?: boolean;
    remember: (next: DeviceGrantRecoveryRequest) => Promise<Candidate>;
  },
) {
  const { active, candidate } = options;
  const target = safeUrl(options.serverUrl);
  requirePairing(!target.search);
  const origin = target.origin,
    server = normalizeServerUrl(options.serverUrl);
  const http = transport(options, server);
  const generation = active.generation + 1;
  const expected = DeviceGrantRecoveryRequest.parse({
    ...active,
    generation,
    fingerprint: candidate.signer.fingerprint,
  });
  requirePairing(expected.fingerprint !== active.fingerprint);
  if (options.recoveryOnly) requirePairing(candidate.recovery, RECOVER);
  if (candidate.recovery) {
    requirePairing(
      Object.entries(expected).every(
        ([field, value]) => candidate.recovery?.[field as keyof DeviceGrantRecoveryRequest] === value,
      ),
      PROTECTED,
    );
    try {
      return await recover(http, origin, candidate.signer, expected, active.clientId, "rotation");
    } catch (error) {
      // Only an explicit negative response permits a fresh attempt. Proving
      // the old key is still live below prevents a second transition.
      if (options.recoveryOnly || !(error instanceof NoCommittedBinding)) throw error;
    }
  }
  const signal = options.signal ?? new AbortController().signal;
  const { token } = await exchangeDeviceKey(
    { serverUrl: server, deviceId: active.deviceId },
    {
      active: async () => ({ recovery: active, signer: await options.openCurrent() }),
    },
    signal,
    { fetchFn: options.fetchFn, now: options.now },
  );
  const started = await http.rotation("/challenge", { publicKey: candidate.signer.publicKey }, token);
  const parsed = DeviceRotationChallenge.safeParse(started.body);
  requirePairing(started.status === 200 && parsed.success);
  const c = parsed.data;
  requirePairing(
    c.origin === origin &&
      c.deviceId === active.deviceId &&
      c.organizationId === active.organizationId &&
      c.ownerUserId === active.ownerUserId &&
      c.clientId === active.clientId &&
      c.generation === active.generation &&
      c.nextGeneration === generation &&
      c.fingerprint === expected.fingerprint &&
      c.oldFingerprint === active.fingerprint &&
      isLiveDeviceChallenge(c, http.clock()) &&
      c.expiresAt <= http.clock() + DEVICE_GRANT_SECONDS * 1000,
  );
  const reopened = await options.remember(expected);
  requirePairing(
    reopened.signer.fingerprint === expected.fingerprint &&
      reopened.recovery?.approvalId === active.approvalId,
    PROTECTED,
  );
  const current = await options.openCurrent();
  requirePairing(current.fingerprint === active.fingerprint, PROTECTED);
  http.check(c.expiresAt);
  const proof = DeviceRotationProof.parse({
    current: current.signRotation(c, "current", http.clock()),
    candidate: reopened.signer.signRotation(c, "candidate", http.clock()),
  });
  const reply = await http
    .rotation("", { challengeId: c.challengeId, proof }, token, c.expiresAt)
    .catch(() => {
      http.check();
      return undefined;
    });
  if (!reply || reply.status >= 500) return recover(http, origin, reopened.signer, expected, active.clientId);
  return checkBinding(reply, expected);
}

const Metadata = z
  .object({
    active: z.object({ recovery: DeviceGrantRecoveryRequest }).optional(),
    previous: z.object({ generation: z.int().positive() }).optional(),
    pending: z.object({ recovery: DeviceGrantRecoveryRequest.optional() }).optional(),
  })
  .nullable();

async function pair(options: PairOptions): Promise<EnrollResult> {
  const url = safeUrl(options.serverUrl);
  requirePairing(!url.search);
  const origin = url.origin,
    server = normalizeServerUrl(options.serverUrl);
  const http = transport(options, server);
  http.check();
  const saved = await readEnrollment(options.home);
  const intent = options.intent ?? "new";
  const authority =
    options.authority ??
    (await supervisor?.({
      home: options.home,
      origin,
      ...(saved.deviceKeyRef ? { reference: saved.deviceKeyRef } : {}),
    }));
  // Transition mode: no protected signer at all (a headless service without a qualified key store). Only a plain new
  // device-code pairing may fall back; a typed code, an upgrade or a saved protected reference never does.
  if (!authority && !options.typedCode && intent === "new" && !saved.deviceKeyRef) throw new LegacyFallback();
  requirePairing(authority, PROTECTED);
  const { context, provider } = authority;
  requirePairing(
    context.origin === origin &&
      context.clientId === CLIENT_ID &&
      (!saved.deviceKeyRef || saved.deviceKeyRef === context.reference),
    PROTECTED,
  );
  if (saved.deviceKeyRef || saved.deviceId)
    requirePairing(saved.serverUrl && normalizeServerUrl(saved.serverUrl) === server);
  const status = await authority.keyStatus?.();
  requirePairing(!authority.keyStatus || status === "present" || status === "lost", PROTECTED);
  const keys = serviceDeviceKeys(context, provider);
  const state = Metadata.parse(await provider.read(context));
  const active = state?.active?.recovery;
  const name = proposedDeviceName(options.name ?? saved.deviceName);
  async function install(binding: DeviceGrantBinding, web?: string) {
    http.check();
    const changing = active && binding.generation === active.generation + 1;
    if (changing) await confirmDeviceKey(options, await keys.pending(), binding);
    await keys.promote(binding);
    const current = await keys.active();
    requirePairing(
      current.recovery.approvalId === binding.recoveryId &&
        current.recovery.deviceId === binding.deviceId &&
        current.recovery.organizationId === binding.organizationId &&
        current.recovery.generation === binding.generation,
      RECOVER,
    );
    const installed = await saveEnrollment(
      options.home,
      binding,
      server,
      name,
      context.reference,
      saved,
      web,
    );
    if (changing) await keys.retire(binding);
    return installed;
  }

  if (active && saved.deviceKeyRef && state?.pending?.recovery) {
    const rotation = state.pending.recovery.approvalId === active.approvalId;
    requirePairing(
      !rotation && intent === "replace_lost_key",
      rotation
        ? "Resume this protected change with enroll --rotate-key."
        : "Resume this owner-approved replacement with enroll --replace-lost-key.",
    );
  }
  // Reopen the verified state through the qualified store before signing anything, including after a crash
  // between promotion and publishing the public reference. Never infer a missing key from a failed read.
  if (state?.pending?.recovery || (active && !saved.deviceKeyRef && status !== "lost")) {
    const { signer, recovery } = state?.pending?.recovery ? await keys.pending() : await keys.active();
    requirePairing(
      recovery &&
        (!saved.deviceId || saved.deviceId === recovery.deviceId) &&
        (!saved.organizationId || saved.organizationId === recovery.organizationId),
      RECOVER,
    );
    const pending: PendingApproval | undefined = state?.pending?.recovery
      ? {
          intent: active ? "replace_lost_key" : saved.deviceId ? "upgrade" : "new",
          release: keys.releaseExpired,
        }
      : undefined;
    return install(await recover(http, origin, signer, recovery, CLIENT_ID, pending), saved.webUrl);
  }
  if (status === "lost" && intent !== "replace_lost_key")
    throw new PairingError(
      "Device key lost. Run enroll --replace-lost-key and approve the replacement in Settings.",
      "refused",
    );
  if (intent === "replace_lost_key") {
    requirePairing(
      status === "lost" &&
        active &&
        saved.deviceKeyRef &&
        saved.deviceId === active.deviceId &&
        saved.organizationId === active.organizationId &&
        active.clientId === CLIENT_ID,
      PROTECTED,
    );
  } else {
    requirePairing(!active && !saved.deviceKeyRef, PROTECTED);
    if (intent === "upgrade") requirePairing(saved.deviceId);
    else
      requirePairing(
        !saved.deviceId,
        "This device is already enrolled. Run enroll --upgrade to request a protected key.",
      );
  }

  http.check();
  const generation = (active?.generation ?? 0) + 1;
  const prepared = await keys.prepare(generation);
  const pending = await keys.pending();
  const { signer } = pending;
  requirePairing(
    !pending.recovery &&
      pending.generation === generation &&
      prepared.fingerprint === signer.fingerprint &&
      signer.fingerprint !== active?.fingerprint,
    PROTECTED,
  );
  const { binding, web } = await pairWithCandidate({
    ...options,
    clientId: CLIENT_ID,
    signer,
    active,
    intent,
    name,
    generation,
    deviceId: saved.deviceId,
    organizationId: saved.organizationId,
    remember: async (expected) => {
      await keys.remember(expected);
      return keys.pending();
    },
  });
  return install(binding, web);
}

/** One RFC grant path for service managers and desktop main. Host storage remains outside the transport. */
export async function pairWithCandidate(
  options: GrantOptions & {
    clientId: string;
    name: string;
    serverUrl: string;
    intent: DeviceGrantStartRequest["intent"];
    signer: DeviceSigner;
    generation: number;
    deviceId?: string | null | undefined;
    organizationId?: string | null | undefined;
    active?: DeviceGrantRecoveryRequest | undefined;
    recovery?: DeviceGrantRecoveryRequest | undefined;
    releaseExpired?: PendingApproval["release"];
    remember: (
      expected: DeviceGrantRecoveryRequest,
    ) => Promise<{ signer: DeviceSigner; recovery?: DeviceGrantRecoveryRequest | undefined }>;
  },
) {
  const url = safeUrl(options.serverUrl);
  requirePairing(!url.search);
  const origin = url.origin;
  const http = transport(options, normalizeServerUrl(options.serverUrl));
  const { clientId, signer, name, intent, active, generation, recovery } = options;
  http.check();
  if (recovery) {
    requirePairing(
      recovery.generation === generation &&
        (!options.deviceId || options.deviceId === recovery.deviceId) &&
        (!options.organizationId || options.organizationId === recovery.organizationId),
    );
    const pending = options.releaseExpired ? { intent, release: options.releaseExpired } : undefined;
    return {
      binding: await recover(http, origin, signer, recovery, clientId, pending),
      web: options.webOrigin,
    };
  }
  const request = DeviceGrantStartRequest.parse({
    client_id: clientId,
    public_key: signer.publicKey,
    name,
    platform: platformOf(),
    runtime_version: RUNTIME_VERSION,
    intent,
    ...(intent !== "new" ? { device_id: options.deviceId } : {}),
  });
  const { token, web, deadline } = await waitForOwner(
    options,
    http,
    request,
    signer.fingerprint,
    active?.generation,
  );
  const challenge = token.challenge;
  http.check(deadline);
  requirePairing(
    challenge.purpose === intent &&
      challenge.origin === origin &&
      challenge.clientId === clientId &&
      challenge.fingerprint === signer.fingerprint &&
      isLiveDeviceChallenge(challenge, http.clock()) &&
      (!options.organizationId || challenge.organizationId === options.organizationId),
  );
  if (challenge.purpose === "new") requirePairing(challenge.enrollmentId === challenge.approvalId);
  else requirePairing(challenge.deviceId === token.device_id && token.device_id === options.deviceId);
  if (challenge.purpose === "replace_lost_key") {
    requirePairing(
      active &&
        challenge.generation === active.generation &&
        challenge.nextGeneration === generation &&
        challenge.oldFingerprint === active.fingerprint &&
        challenge.ownerUserId === active.ownerUserId &&
        challenge.organizationId === active.organizationId,
    );
  }
  const expected = DeviceGrantRecoveryRequest.parse({
    organizationId: challenge.organizationId,
    ownerUserId: challenge.ownerUserId,
    clientId: clientId,
    deviceId: token.device_id,
    generation,
    fingerprint: signer.fingerprint,
    approvalId: challenge.approvalId,
  });
  const reopened = await options.remember(expected);
  requirePairing(
    reopened.signer.fingerprint === signer.fingerprint &&
      reopened.recovery?.approvalId === expected.approvalId,
    PROTECTED,
  );
  http.check(deadline);
  const completion = DeviceGrantCompletion.parse({
    challengeId: challenge.challengeId,
    proof: reopened.signer.signEnrollment(challenge, http.clock()),
  });
  let result: Reply | undefined;
  try {
    result = await http.post("/complete", JSON.stringify(completion), deadline, token.access_token);
  } catch (error) {
    http.check();
    if (error instanceof PairingCancelledError || error instanceof PairingError) throw error;
  }
  const binding =
    !result || result.status >= 500
      ? await recover(http, origin, reopened.signer, expected, clientId)
      : checkBinding(result, expected);
  return { binding, web };
}
/** Suppress all provider, filesystem, network and Zod diagnostics at the terminal boundary. */
export async function pairByDeviceCode(options: PairOptions): Promise<EnrollResult> {
  try {
    return await pair(options);
  } catch (error) {
    if (options.signal?.aborted) throw new PairingCancelledError();
    if (error instanceof PairingError || error instanceof PairingCancelledError) throw error;
    if (!(error instanceof LegacyFallback)) throw new PairingError(PROTECTED, "refused");
  }
  try {
    const { pairLegacyDevice } = await import("./legacy-device.js");
    return await pairLegacyDevice(options);
  } catch (error) {
    if (options.signal?.aborted) throw new PairingCancelledError();
    if (error instanceof PairingError || error instanceof PairingCancelledError) throw error;
    throw new PairingError(LEGACY_UNREACHABLE, "refused");
  }
}

/** Explicit maintenance of a protected service identity. Never create a new
 * approval, read a legacy token or change this installation's reference. */
export async function rotateDeviceKey(options: PairOptions): Promise<EnrollResult> {
  try {
    const { home, authority } = options;
    const saved = await readEnrollment(home);
    const url = safeUrl(options.serverUrl);
    const server = normalizeServerUrl(options.serverUrl);
    const { deviceId, organizationId, deviceKeyRef: reference } = saved;
    requirePairing(
      !url.search &&
        deviceId &&
        organizationId &&
        reference &&
        saved.serverUrl &&
        normalizeServerUrl(saved.serverUrl) === server,
      PROTECTED,
    );
    const source = authority ?? (await resolvePairingAuthority({ home, origin: url.origin, reference }));
    requirePairing(
      source &&
        source.context.clientId === CLIENT_ID &&
        source.context.origin === url.origin &&
        source.context.reference === reference,
      PROTECTED,
    );
    const status = await source.keyStatus?.();
    requirePairing(!source.keyStatus || status === "present" || status === "lost", PROTECTED);
    const keys = serviceDeviceKeys(source.context, source.provider);
    const state = Metadata.parse(await source.provider.read(source.context));
    const active = state?.active?.recovery;
    requirePairing(
      active && active.deviceId === deviceId && active.organizationId === organizationId,
      PROTECTED,
    );
    const result = (generation: number) => ({
      serverUrl: server,
      name: proposedDeviceName(saved.deviceName),
      deviceId,
      organizationId,
      generation,
      deviceKeyRef: reference,
    });
    if (state.previous) {
      const current = await keys.active();
      const binding = {
        organizationId,
        deviceId,
        generation: active.generation,
        recoveryId: active.approvalId,
      };
      await confirmDeviceKey(options, current, binding);
      await keys.retire(binding);
      return result(active.generation);
    }
    if (status === "lost" && !state.pending?.recovery)
      throw new PairingError(
        "Device key lost. Run enroll --replace-lost-key and approve the replacement in Settings.",
        "refused",
      );
    const openCurrent = async () => {
      const current = await keys.active();
      requirePairing(
        current.recovery.fingerprint === active.fingerprint &&
          current.recovery.approvalId === active.approvalId &&
          current.recovery.generation === active.generation &&
          current.recovery.deviceId === deviceId &&
          current.recovery.organizationId === organizationId &&
          current.recovery.ownerUserId === active.ownerUserId,
        PROTECTED,
      );
      return current.signer;
    };
    if (!state.pending?.recovery) await openCurrent();
    await keys.prepare(active.generation + 1);
    const candidate = await keys.pending();
    const binding = await rotateWithCandidate({
      ...options,
      active,
      openCurrent,
      candidate,
      remember: async (next) => {
        await keys.remember(next);
        return keys.pending();
      },
    });
    await confirmDeviceKey(options, await keys.pending(), binding);
    await keys.promote(binding);
    await keys.retire(binding);
    return result(binding.generation);
  } catch (error) {
    if (options.signal?.aborted) throw new PairingCancelledError();
    if (error instanceof PairingError || error instanceof PairingCancelledError) throw error;
    throw new PairingError(PROTECTED, "refused");
  }
}

/** The workspace has no self-upgrade route (an older server) or refused the token. Stay legacy. */
export class LegacyUpgradeUnavailable extends Error {
  constructor(readonly status: number) {
    super(`legacy self-upgrade unavailable (HTTP ${status})`);
    this.name = "LegacyUpgradeUnavailable";
  }
}

/**
 * ADR-0110: a runtime that still holds its v0.6.8 token binds a key of its own custody to the same
 * device, with that token as the only authority and no owner review. The token proves this is the
 * device; the key then proves itself. The public coordinates are saved before signing, so a lost
 * reply is recovered with the same key through the ordinary recovery routes.
 */
export async function upgradeLegacyDevice(options: {
  home: string;
  serverUrl: string;
  deviceId: string;
  token: string;
  authority: PairingAuthority;
  name?: string | undefined;
  fetchFn?: typeof fetch;
  now?: () => number;
  signal?: AbortSignal;
}): Promise<EnrollResult> {
  const url = safeUrl(options.serverUrl);
  requirePairing(!url.search);
  const origin = url.origin,
    server = normalizeServerUrl(options.serverUrl);
  const http = transport({ ...options, sleep: undefined }, server);
  const saved = await readEnrollment(options.home);
  const { context, provider } = options.authority;
  requirePairing(
    !saved.deviceKeyRef &&
      (!saved.deviceId || saved.deviceId === options.deviceId) &&
      (!saved.serverUrl || normalizeServerUrl(saved.serverUrl) === server) &&
      context.origin === origin &&
      context.clientId === CLIENT_ID,
    PROTECTED,
  );
  const keys = serviceDeviceKeys(context, provider);
  const state = Metadata.parse(await provider.read(context));
  const name = proposedDeviceName(options.name ?? saved.deviceName);
  async function install(binding: DeviceGrantBinding) {
    http.check();
    await keys.promote(binding);
    const current = await keys.active();
    requirePairing(
      current.recovery.approvalId === binding.recoveryId &&
        current.recovery.deviceId === options.deviceId &&
        current.recovery.organizationId === binding.organizationId &&
        current.recovery.generation === 1,
      RECOVER,
    );
    return saveEnrollment(options.home, binding, server, name, context.reference, saved, saved.webUrl);
  }
  // A previous attempt sent its proof (or even promoted) and lost the outcome: recover it.
  const resumable = state?.pending?.recovery ?? state?.active?.recovery;
  if (resumable) {
    requirePairing(!state?.active || !state.pending, PROTECTED);
    const { signer, recovery } = state?.pending?.recovery ? await keys.pending() : await keys.active();
    requirePairing(recovery && recovery.deviceId === options.deviceId && recovery.generation === 1, RECOVER);
    const pending: PendingApproval | undefined = state?.pending?.recovery
      ? { intent: "upgrade", release: keys.releaseExpired }
      : undefined;
    return install(await recover(http, origin, signer, recovery, CLIENT_ID, pending));
  }
  await keys.prepare(1);
  const { signer, recovery: stale } = await keys.pending();
  requirePairing(!stale, PROTECTED);
  const bearer = options.token;
  const started = await http
    .post("/challenge", JSON.stringify({ publicKey: signer.publicKey }), undefined, bearer, "legacy-upgrade")
    .catch(() => {
      http.check();
      throw new LegacyUpgradeUnavailable(0);
    });
  if (started.status === 401 || started.status === 403 || started.status === 404 || started.status === 405)
    throw new LegacyUpgradeUnavailable(started.status);
  const parsed = DeviceEnrollmentChallenge.safeParse(started.body);
  requirePairing(started.status === 200 && parsed.success, UPGRADE);
  const c = parsed.data;
  requirePairing(
    c.purpose === "upgrade" &&
      c.origin === origin &&
      c.clientId === CLIENT_ID &&
      c.deviceId === options.deviceId &&
      c.fingerprint === signer.fingerprint &&
      c.generation === 1 &&
      (!saved.organizationId || c.organizationId === saved.organizationId) &&
      isLiveDeviceChallenge(c, http.clock()) &&
      c.expiresAt <= http.clock() + DEVICE_GRANT_SECONDS * 1000,
  );
  const expected = DeviceGrantRecoveryRequest.parse({
    organizationId: c.organizationId,
    ownerUserId: c.ownerUserId,
    clientId: CLIENT_ID,
    deviceId: c.deviceId,
    generation: 1,
    fingerprint: signer.fingerprint,
    approvalId: c.approvalId,
  });
  await keys.remember(expected);
  const reopened = await keys.pending();
  requirePairing(
    reopened.signer.fingerprint === signer.fingerprint && reopened.recovery?.approvalId === c.approvalId,
    PROTECTED,
  );
  http.check(c.expiresAt);
  const completion = DeviceGrantCompletion.parse({
    challengeId: c.challengeId,
    proof: reopened.signer.signEnrollment(c, http.clock()),
  });
  let result: Reply | undefined;
  try {
    result = await http.post("", JSON.stringify(completion), c.expiresAt, bearer, "legacy-upgrade");
  } catch (error) {
    http.check();
    if (error instanceof PairingCancelledError || error instanceof PairingError) throw error;
  }
  const binding =
    !result || result.status >= 500
      ? await recover(http, origin, reopened.signer, expected, CLIENT_ID)
      : checkBinding(result, expected);
  return install(binding);
}
