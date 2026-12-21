// ADR-0104 TEMPORARY transition mode (v0.7.0, owner-approved 2026-12-19): a runtime without a protected signer
// (a headless systemd/launchd service, or a v0.6.8 install upgraded in place) keeps working with its v0.6.8 device
// token while the server accepts it (`OCW_ACCEPT_LEGACY_DEVICE_TOKEN`). The signed path always wins when a protected
// signer exists; a bound device is never admitted by a token and a token never authorizes key binding.
//
//   - pairing: v0.6.8's device-code flow (`POST /api/v1/devices/pairings`, poll `/pairings/token`), saving the token
//     to `<home>/device-token` (0600) and the public coordinates to runtime.json;
//   - token: `OCW_DEVICE_TOKEN`, else `OCW_DEVICE_TOKEN_FILE`, else runtime.json's `deviceTokenPath`, else the managed
//     `<home>/device-token`, exactly as v0.6.8 read it;
//   - exchange: `POST /api/v1/devices/token` with the token as Bearer → an unbound 10-minute device JWT.
// Neither the token, the device code nor the JWT is ever printed or logged.

import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  DeviceAccessToken,
  LegacyDeviceEnrollment,
  PAIRING_SLOW_DOWN_STEP_SECONDS,
  PairingErrorCode,
  StartPairingResponse,
} from "@ocw/contracts";
import type { RuntimeConfig } from "./config.js";
import {
  type EnrollResult,
  normalizeServerUrl,
  platformOf,
  proposedDeviceName,
  readEnrollment,
} from "./enroll.js";
import {
  PAIRING_DENIED_MESSAGE,
  PAIRING_EXPIRED_MESSAGE,
  PairingCancelledError,
  PairingError,
  type PairOptions,
} from "./pair.js";
import { RUNTIME_VERSION } from "./version.js";

/** Logged (and shown by doctor) while the daemon runs on a legacy token. */
export const LEGACY_MODE_NOTICE =
  "This device runs in legacy transition mode (device token, no protected key). It upgrades itself to a signed identity on its next start once the workspace runs 0.7.";
/** Logged when the server refuses the legacy token (flag off, device upgraded or revoked, wrong token). */
export const LEGACY_REFUSED_NOTICE =
  "The workspace refused this device's legacy token. Upgrade the device (ocw-runtime enroll --upgrade, approved in Settings › Devices) or pair it again.";

const MAX_TOKEN_BYTES = 4096;
const TokenText = /^[\x21-\x7e]{16,512}$/;

export interface LegacyTokenSource {
  /** `OCW_DEVICE_TOKEN`, captured before the environment is cleared for child processes. */
  envToken?: string;
  /** `OCW_DEVICE_TOKEN_FILE`, captured the same way. */
  envFile?: string;
}

/** Capture the v0.6.8 inputs from `env` (callers delete them right after, so no child inherits them). */
export function captureLegacyTokenSource(env: NodeJS.ProcessEnv): LegacyTokenSource {
  return {
    ...(env.OCW_DEVICE_TOKEN?.trim() ? { envToken: env.OCW_DEVICE_TOKEN.trim() } : {}),
    ...(env.OCW_DEVICE_TOKEN_FILE?.trim() ? { envFile: env.OCW_DEVICE_TOKEN_FILE.trim() } : {}),
  };
}

/** The v0.6.8 device token, or null. Reads a regular file only, bounded; never follows a final symlink. */
export async function readLegacyDeviceToken(
  home: string,
  config: Pick<RuntimeConfig, "deviceTokenPath">,
  source: LegacyTokenSource,
): Promise<string | null> {
  if (source.envToken) return TokenText.test(source.envToken) ? source.envToken : null;
  const raw = source.envFile ?? config.deviceTokenPath ?? join(home, "device-token");
  const file = raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw;
  try {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > MAX_TOKEN_BYTES) return null;
      const token = (await handle.readFile("utf8")).trim();
      return TokenText.test(token) ? token : null;
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

/** The server refused the legacy token (401/403). */
export class LegacyDeviceRefusedError extends Error {
  constructor(readonly status: number) {
    super(`legacy device token refused (HTTP ${status})`);
  }
}

/** `POST <endpoint>` with the legacy token → an unbound device JWT. Throws `LegacyDeviceRefusedError` on 401/403. */
export async function exchangeLegacyToken(
  endpoint: string,
  deviceToken: string,
  signal: AbortSignal,
  fetchFn: typeof fetch = fetch,
): Promise<{ token: string; expiresAtMs: number }> {
  const res = await fetchFn(endpoint, {
    method: "POST",
    headers: { Authorization: `Bearer ${deviceToken}` },
    redirect: "error",
    signal,
  });
  if (res.status === 401 || res.status === 403) {
    await res.body?.cancel().catch(() => undefined);
    throw new LegacyDeviceRefusedError(res.status);
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`device token exchange failed (HTTP ${res.status})`);
  }
  const parsed = DeviceAccessToken.safeParse(await res.json().catch(() => null));
  const expiresAtMs = parsed.success ? Date.parse(parsed.data.expiresAt) : Number.NaN;
  if (!parsed.success || !parsed.data.token || !Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now())
    throw new Error("device token exchange returned an invalid answer");
  return { token: parsed.data.token, expiresAtMs };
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

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
function plainHttpToNetwork(serverUrl: string): boolean {
  const url = new URL(serverUrl);
  if (url.protocol !== "http:") return false;
  const host = url.hostname.toLowerCase();
  return !(LOOPBACK_HOSTS.has(host) || /^127(\.\d{1,3}){3}$/.test(host) || host.endsWith(".localhost"));
}

function apiError(body: unknown, status: number, what: string): string {
  const message = (body as { error?: { message?: unknown } } | null)?.error?.message;
  return typeof message === "string" && message.trim() && message.length <= 300
    ? message
    : `${what} failed (HTTP ${status})`;
}

type Poll =
  | { kind: "approved"; response: LegacyDeviceEnrollment }
  | { kind: "pending" }
  | { kind: "slow_down" };

async function poll(server: string, deviceCode: string, opts: PairOptions): Promise<Poll> {
  const res = await (opts.fetchFn ?? fetch)(`${server}/api/v1/devices/pairings/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ deviceCode }),
    redirect: "error",
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  const body = (await res.json().catch(() => null)) as unknown;
  if (res.ok) {
    const approved = LegacyDeviceEnrollment.safeParse(withoutBadOptionalFields(body));
    if (!approved.success)
      throw new PairingError("The server approved the pairing but its answer is not valid.", "refused");
    return { kind: "approved", response: approved.data };
  }
  if (res.status === 429) return { kind: "slow_down" };
  if (res.status >= 500) return { kind: "pending" };
  const code = PairingErrorCode.safeParse((body as { error?: { code?: unknown } } | null)?.error?.code);
  if (!code.success) throw new PairingError(apiError(body, res.status, "pairing"), "refused");
  switch (code.data) {
    case "authorization_pending":
      return { kind: "pending" };
    case "slow_down":
      return { kind: "slow_down" };
    case "access_denied":
      throw new PairingError(PAIRING_DENIED_MESSAGE, "denied");
    case "expired_token":
      throw new PairingError(PAIRING_EXPIRED_MESSAGE, "expired");
  }
}

const OPTIONAL_FIELDS = ["name", "webUrl", "organizationName", "ownerName"] as const;
/** The approved answer is the token's only copy: an over-long optional label must not lose it (v0.6.8 LO-01). */
function withoutBadOptionalFields(body: unknown): unknown {
  if (typeof body !== "object" || body === null) return body;
  const out: Record<string, unknown> = { ...body };
  for (const key of OPTIONAL_FIELDS)
    if (key in out && !LegacyDeviceEnrollment.shape[key].safeParse(out[key]).success) delete out[key];
  return out;
}

/**
 * v0.6.8's device-code pairing, used only when this runtime has no protected signer. Refuses a device that already
 * holds a protected key reference (a bound device is never re-admitted by a token).
 */
export async function pairLegacyDevice(options: PairOptions): Promise<EnrollResult> {
  const server = normalizeServerUrl(options.serverUrl);
  const saved = await readEnrollment(options.home);
  if (saved.deviceKeyRef)
    throw new PairingError(
      "This device already holds a protected key. Unlock its key store and retry.",
      "refused",
    );
  const name = proposedDeviceName(options.name ?? saved.deviceName);
  const fetchFn = options.fetchFn ?? fetch;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const out = options.out ?? ((line: string) => process.stdout.write(`${line}\n`));
  const warn = options.warn ?? ((line: string) => process.stderr.write(`${line}\n`));
  const { signal } = options;
  const cancelled = () => {
    if (signal?.aborted) throw new PairingCancelledError();
  };

  warn(
    "No protected key store is available here: pairing in legacy transition mode (device token). Upgrade this device to a signed identity later.",
  );
  if (plainHttpToNetwork(server))
    warn(
      "Warning: the server uses plain http; the device token will cross the network unencrypted. Use https when the server is not on this machine.",
    );
  cancelled();
  const startRes = await fetchFn(`${server}/api/v1/devices/pairings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, platform: platformOf(), runtimeVersion: RUNTIME_VERSION }),
    redirect: "error",
    ...(signal ? { signal } : {}),
  });
  const startBody = (await startRes.json().catch(() => null)) as unknown;
  if (!startRes.ok)
    throw new PairingError(apiError(startBody, startRes.status, "starting the pairing"), "refused");
  const parsed = StartPairingResponse.safeParse(startBody);
  if (!parsed.success)
    throw new PairingError(
      "The server sent something that is not a valid pairing answer; check that it is the workspace API URL.",
      "refused",
    );
  const start = parsed.data;
  const deadline = now() + start.expiresIn * 1000;
  const minutes = Math.max(1, Math.round(start.expiresIn / 60));
  out("To pair this computer, open:");
  out(`  ${start.verificationUriComplete}`);
  out(`or open ${start.verificationUri} and enter the code:`);
  out(`  ${start.userCode}`);
  out(
    `Waiting for approval (expires in ${minutes} minute${minutes === 1 ? "" : "s"}). Press Ctrl-C to cancel.`,
  );

  let interval = start.interval;
  for (;;) {
    await sleep(interval * 1000, signal);
    cancelled();
    if (now() >= deadline) throw new PairingError(PAIRING_EXPIRED_MESSAGE, "expired");
    const outcome = await poll(server, start.deviceCode, options).catch((error: unknown): Poll => {
      cancelled();
      if (error instanceof PairingError) throw error;
      return { kind: "pending" }; // the network or the API is down for a moment: keep the pairing
    });
    cancelled();
    if (outcome.kind === "approved")
      return saveLegacyEnrollment(options.home, outcome.response, server, name);
    if (outcome.kind === "slow_down") interval += PAIRING_SLOW_DOWN_STEP_SECONDS;
  }
}

async function writeAtomic(path: string, text: string): Promise<void> {
  const tmp = `${path}.${randomUUID()}.tmp`;
  const file = await open(tmp, "wx", 0o600);
  try {
    try {
      await file.writeFile(text);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(tmp, path);
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
}

/** The token (0600, atomic) to the managed file, then runtime.json with the public coordinates, other keys kept. */
export async function saveLegacyEnrollment(
  home: string,
  response: LegacyDeviceEnrollment,
  serverUrl: string,
  name: string,
): Promise<EnrollResult> {
  const kept: Record<string, unknown> = { ...(await readEnrollment(home)) };
  if (kept.deviceKeyRef) throw new PairingError("This device already holds a protected key.", "refused");
  const tokenPath = join(home, "device-token");
  await writeAtomic(tokenPath, `${response.deviceToken}\n`);
  delete kept.webUrl;
  delete kept.pairedWith;
  // The managed file now holds the token; a stale external path must not shadow it.
  delete kept.deviceTokenPath;
  const deviceName = response.name ?? name;
  const pairedWith =
    response.organizationName !== undefined && response.ownerName !== undefined
      ? { organization: response.organizationName, owner: response.ownerName, at: new Date().toISOString() }
      : undefined;
  const config = {
    ...kept,
    serverUrl,
    deviceName,
    deviceId: response.deviceId,
    organizationId: response.organizationId,
    ...(response.webUrl ? { webUrl: response.webUrl } : {}),
    ...(pairedWith ? { pairedWith } : {}),
  };
  await writeAtomic(join(home, "runtime.json"), `${JSON.stringify(config, null, 2)}\n`);
  return {
    deviceId: response.deviceId,
    organizationId: response.organizationId,
    name: deviceName,
    serverUrl,
    tokenPath,
    ...(response.webUrl ? { webUrl: response.webUrl } : {}),
    ...(pairedWith ? { pairedWith } : {}),
  };
}
