import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  type KeyObject,
  randomBytes,
} from "node:crypto";
import { fstatSync } from "node:fs";
import { Socket } from "node:net";
import type { Duplex } from "node:stream";
import { DeviceExchangeChallenge, DeviceGrantRecoveryRequest } from "@ocw/contracts";
import { z } from "zod";
import { openDeviceSigner } from "./device-signer.js";

/** Main and the daemon share this private format. Never import it into a preload or renderer. */
export const DESKTOP_CLIENT_ID = "ocw-desktop";
/** Sent only by an admitted desktop link after a terminal server rejection. */
export const DESKTOP_REVOKED_EXIT = 77;
export const DesktopControl = z.strictObject({
  kind: z.literal("desktop-control-v1"),
  installationId: z.uuid(),
  generation: z.int().positive(),
  token: z.string().regex(/^[0-9a-f]{64}$/),
});
export type DesktopControl = z.infer<typeof DesktopControl>;
export const DesktopOrigin = DeviceExchangeChallenge.shape.origin;
export const DesktopRecovery = DeviceGrantRecoveryRequest.extend({ clientId: z.literal(DESKTOP_CLIENT_ID) });
export const FolderPairingId = z.string().regex(/^[0-9a-f]{64}$/);
export const PrivateKeyBytes = z.string().regex(/^[A-Za-z0-9+/]{64}$/);
export const DesktopBinding = z.strictObject({
  apiUrl: DesktopOrigin,
  webUrl: DesktopOrigin,
  pairingId: FolderPairingId,
  recovery: DesktopRecovery,
});
const SignedDesktopIdentity = DesktopBinding.extend({
  kind: z.literal("signed"),
  privateKey: PrivateKeyBytes,
});
export const DesktopIdentity = z.discriminatedUnion("kind", [
  SignedDesktopIdentity,
  z.strictObject({
    kind: z.literal("legacy"),
    apiUrl: DesktopOrigin,
    deviceId: z.uuid(),
    organizationId: z.uuid(),
    token: z.string().min(16).max(512),
    pairingId: FolderPairingId,
  }),
]);
export type DesktopIdentity = z.infer<typeof DesktopIdentity>;

/** Preserve the v1 record namespace at upgrade without retaining the prior bearer. */
export function legacyPairingId(token: string, apiUrl: string) {
  return createHmac("sha256", token)
    .update(`ocw.folder.pairing.v1\0${new URL(apiUrl).toString()}`)
    .digest("hex");
}

export function encodeDesktopKey(key: KeyObject) {
  const bytes = key.export({ format: "der", type: "pkcs8" });
  try {
    return PrivateKeyBytes.parse(bytes.toString("base64"));
  } finally {
    bytes.fill(0);
  }
}

export function desktopKey(encoded: string) {
  const bytes = Buffer.from(PrivateKeyBytes.parse(encoded), "base64");
  try {
    const key = createPrivateKey({ format: "der", type: "pkcs8", key: bytes });
    if (key.asymmetricKeyType !== "ed25519") throw new Error();
    return key;
  } finally {
    bytes.fill(0);
  }
}

export function desktopFingerprint(encoded: string) {
  const raw = createPublicKey(desktopKey(encoded)).export({ format: "jwk" }).x;
  if (!raw) throw new Error();
  return createHash("sha256").update(Buffer.from(raw, "base64url")).digest("hex");
}

export async function desktopSigner(origin: string, privateKey: string, fingerprint: string) {
  const key = desktopKey(privateKey);
  return openDeviceSigner({ load: async () => key }, fingerprint, {
    origin: DesktopOrigin.parse(origin),
    clientId: DESKTOP_CLIENT_ID,
  });
}

// An inherited, anonymous pipe is the only launch authority. A fresh child challenge confines the
// packet to this process and invocation. The separate folder channel only sees its own random key.
const Packet = z.strictObject({
  version: z.literal(1),
  nonce: z.string().regex(/^[0-9a-f]{64}$/),
  pid: z.int().positive(),
  parentPid: z.int().positive(),
  // ADR-0104 transition mode: a store that still holds a v0.6.8 token launches the daemon with it.
  identity: DesktopIdentity.nullable(),
  control: DesktopControl.optional(),
  folderSecret: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
});
const HANDOFF_TIMEOUT_MS = 10_000;
const HANDOFF_MAX_BYTES = 8192;
const refused = () => new Error("Desktop handoff refused");

async function readBytes(pipe: Duplex, challenge = false) {
  const data = Buffer.alloc(challenge ? 32 : HANDOFF_MAX_BYTES);
  let received = 0;
  try {
    for await (const chunk of pipe.iterator({ destroyOnReturn: false })) {
      if (!Buffer.isBuffer(chunk)) throw refused();
      try {
        if (received + chunk.byteLength > data.length) throw refused();
        received += chunk.copy(data, received);
      } finally {
        chunk.fill(0);
      }
      if (challenge && received === data.length) break;
    }
    if (!received || (challenge && received !== data.length)) throw refused();
    return data.toString(challenge ? "hex" : "utf8", 0, received);
  } finally {
    data.fill(0);
  }
}

async function bounded<T>(pipe: Duplex, operation: () => Promise<T>) {
  const timeout = setTimeout(() => pipe.destroy(refused()), HANDOFF_TIMEOUT_MS);
  const failed = Promise.withResolvers<never>();
  const reject = () => failed.reject(refused());
  pipe.on("error", reject);
  try {
    return await Promise.race([failed.promise, operation()]);
  } catch {
    throw refused();
  } finally {
    clearTimeout(timeout);
    pipe.destroy();
    pipe.off("error", reject);
  }
}

export async function sendDesktopLaunch(
  pipe: Duplex,
  pid: number,
  identity: DesktopIdentity | null,
  folderSecret: string | null,
  control?: DesktopControl,
) {
  return bounded(pipe, async () => {
    const nonce = await readBytes(pipe, true);
    const packet = Packet.parse({
      version: 1,
      nonce,
      pid,
      parentPid: process.pid,
      identity,
      folderSecret,
      control,
    });
    const bytes = Buffer.from(JSON.stringify(packet));
    try {
      if (bytes.length > HANDOFF_MAX_BYTES) throw refused();
      await new Promise<void>((resolve, reject) =>
        pipe.end(bytes, (error?: Error | null) => (error ? reject(error) : resolve())),
      );
    } finally {
      bytes.fill(0);
    }
  });
}

type ExpectedLaunch = { pid: number; parentPid: number; apiUrl: string };
type PairedLaunch = {
  identity: DesktopIdentity;
  folderSecret: string;
  control?: DesktopControl;
};
type ControlLaunch = { identity: null; folderSecret: null; control: DesktopControl };
export function receiveDesktopLaunch(
  pipe: Duplex,
  expected: ExpectedLaunch & { acceptControl: true },
): Promise<PairedLaunch | ControlLaunch | null>;
export function receiveDesktopLaunch(pipe: Duplex, expected: ExpectedLaunch): Promise<PairedLaunch | null>;
export async function receiveDesktopLaunch(
  pipe: Duplex,
  expected: ExpectedLaunch & { acceptControl?: true },
) {
  return bounded(pipe, async () => {
    const nonce = randomBytes(32);
    const challenge = nonce.toString("hex");
    try {
      pipe.write(nonce);
      const raw = await readBytes(pipe);
      const decoded: unknown = JSON.parse(raw);
      // Our peer emits canonical JSON. Re-encoding catches duplicate keys before a parser can hide one.
      if (JSON.stringify(decoded) !== raw) throw refused();
      const record = Packet.parse(decoded);
      const { identity, folderSecret, control } = record;
      if (
        control &&
        (!expected.acceptControl ||
          control.token === folderSecret ||
          control.token === identity?.pairingId ||
          (identity?.kind === "signed" &&
            (control.token === identity.privateKey || control.token === identity.recovery.fingerprint)) ||
          (identity?.kind === "legacy" && control.token === identity.token))
      )
        throw refused();
      if (
        record.nonce !== challenge ||
        record.pid !== expected.pid ||
        record.parentPid !== expected.parentPid
      )
        throw refused();
      if (!identity && !folderSecret) return control ? { identity, folderSecret, control } : null;
      if (
        !identity ||
        !folderSecret ||
        identity.apiUrl !== expected.apiUrl ||
        folderSecret === identity.pairingId
      )
        throw refused();
      if (identity.kind === "legacy") {
        if (folderSecret === identity.token) throw refused();
      } else if (desktopFingerprint(identity.privateKey) !== identity.recovery.fingerprint) throw refused();
      return { identity, folderSecret, ...(control ? { control } : {}) };
    } finally {
      nonce.fill(0);
    }
  });
}

/**
 * Descriptor 4 must be the private channel the shell opened: a socket pair, or a named pipe on Windows. The mode is
 * read directly because Node's `Stats.isFIFO()` always answers false on Windows.
 */
export function isLaunchDescriptor(mode: number, platform: NodeJS.Platform = process.platform) {
  return (mode & 0o170000) === (platform === "win32" ? 0o010000 : 0o140000);
}

/** Read and close descriptor 4 before adapters or their children can start. */
export async function readDesktopLaunch(apiUrl: string) {
  try {
    if (!isLaunchDescriptor(fstatSync(4).mode)) throw refused();
    const pipe = new Socket({ fd: 4, readable: true, writable: true });
    const launch = await receiveDesktopLaunch(pipe, {
      pid: process.pid,
      parentPid: process.ppid,
      apiUrl,
      acceptControl: true,
    });
    if (launch?.identity && process.platform !== "win32" && !fstatSync(3).isSocket()) throw refused();
    return launch;
  } catch {
    throw refused();
  }
}
