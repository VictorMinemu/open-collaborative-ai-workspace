// Both entry points require the same signed approval. Only the protected provider persists keys.
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { type DeviceGrantBinding, TypedEnrollmentCode } from "@ocw/contracts";
import { z } from "zod";
import { RuntimeConfigSchema } from "./config.js";
import type { PairOptions } from "./pair.js";

export interface EnrollOptions extends PairOptions {
  code: string;
}

/** Whom the device was paired with (RESEARCH Pitfall 3: the server admin sees who controls it). */
export interface PairedWith {
  organization: string;
  owner: string;
  at: string;
}

export interface EnrollResult {
  deviceId: string;
  organizationId: string;
  name: string;
  serverUrl: string;
  deviceKeyRef?: string;
  generation?: number;
  /** Existing service adapters may still describe a legacy enrollment. */
  tokenPath?: string;
  /** The workspace's web origin, when the API sent it (07.12): `<webUrl>/settings/devices`. */
  webUrl?: string;
  /** The organization and owner, when the API sent both (07.12). */
  pairedWith?: PairedWith;
}

export function platformOf(): "darwin" | "linux" | "win32" {
  const p = process.platform;
  if (p === "darwin" || p === "linux" || p === "win32") return p;
  throw new Error(`unsupported platform ${p}`);
}

/** The server URL without a trailing slash; a path prefix (a reverse proxy under `/ocw`) is kept. */
export function normalizeServerUrl(serverUrl: string): string {
  return new URL(serverUrl).toString().replace(/\/$/, "");
}

/** The proposed device name: the one given, else the hostname without `.local`; at most 80 characters. */
export function proposedDeviceName(name?: string): string {
  return (name?.trim() || hostname().replace(/\.local$/, "")).slice(0, 80);
}

/** A legacy typed code cannot authorize a key. Require a fresh review of this terminal's public key. */
export async function enroll({ code, ...options }: EnrollOptions): Promise<EnrollResult> {
  const { PairingError, pairByDeviceCode } = await import("./pair.js");
  const typed = TypedEnrollmentCode.safeParse(code);
  if (!typed.success || (options.intent !== undefined && options.intent !== "new"))
    throw new PairingError(
      "Invalid code. Run enroll without --code to start a protected pairing.",
      "refused",
    );
  (options.warn ?? ((line) => process.stderr.write(`${line}\n`)))(
    "Compare the new code and key checksum in Settings › Devices before approving this device.",
  );
  return pairByDeviceCode({ ...options, typedCode: typed.data });
}

const LocalEnrollment = RuntimeConfigSchema.pick({
  deviceKeyRef: true,
  deviceId: true,
  deviceName: true,
  webUrl: true,
})
  .extend({ organizationId: z.uuid().optional(), serverUrl: z.url().optional() })
  .loose();
type LocalEnrollment = z.infer<typeof LocalEnrollment>;

/** Never replace unreadable configuration, follow a symlink, or silently change a different enrollment. */
export async function readEnrollment(home: string): Promise<LocalEnrollment> {
  await mkdir(home, { recursive: true, mode: 0o700 });
  const dir = await lstat(home);
  const uid = process.getuid?.();
  if (!dir.isDirectory() || (uid !== undefined && (dir.uid !== uid || (dir.mode & 0o022) !== 0)))
    throw new Error("Unsafe runtime home");
  const file = await open(
    join(home, "runtime.json"),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
  if (!file) return {};
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      (uid !== undefined && (stat.uid !== uid || (stat.mode & 0o022) !== 0))
    )
      throw new Error("Unsafe runtime settings");
    return LocalEnrollment.parse(JSON.parse(await file.readFile("utf8")));
  } finally {
    await file.close();
  }
}

/** Publish only after authenticated completion or recovery, preserving unrelated local settings. */
export async function saveEnrollment(
  home: string,
  response: DeviceGrantBinding,
  serverUrl: string,
  name: string,
  deviceKeyRef: string,
  original: LocalEnrollment,
  webUrl?: string,
): Promise<EnrollResult> {
  const kept = await readEnrollment(home);
  if (JSON.stringify(original) !== JSON.stringify(kept)) throw new Error("Runtime settings changed");
  delete kept.deviceTokenPath;
  delete kept.pairedWith;
  delete kept.webUrl;
  const { deviceId, organizationId, generation } = response;
  const saved = { deviceId, organizationId, deviceKeyRef, serverUrl, ...(webUrl ? { webUrl } : {}) };
  const path = join(home, "runtime.json");
  const tmp = `${path}.${randomUUID()}.tmp`;
  const file = await open(tmp, "wx", 0o600);
  try {
    try {
      await file.writeFile(`${JSON.stringify({ ...kept, ...saved, deviceName: name }, null, 2)}\n`);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(tmp, path);
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
  return { ...saved, name, generation };
}
