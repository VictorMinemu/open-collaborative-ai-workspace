// Installation control is independent of the device key and the per-launch folder credential.
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { z } from "zod";
import { DesktopControl } from "../../../local-runtime/src/desktop-identity.js";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);
export const ControlFile = z.strictObject({
  encrypted: z.base64().min(4).max(32768),
  rejection: Digest.optional(),
});
export const ControlReceipt = z.strictObject({
  version: z.literal(1),
  scope: Digest,
  control: DesktopControl,
  phase: z.enum(["opening", "retiring", "ready"]),
  before: Digest.nullable(),
  bound: z.uuid().nullable(),
});
export type ControlReceipt = z.infer<typeof ControlReceipt>;

/** Use account and installation metadata from the OS. App version, binary path and environment are not identities. */
export function installationScope(directory: string, account: () => string = currentAccount) {
  const stat = lstatSync(directory, { bigint: true });
  const owner = account();
  if (
    !owner ||
    !stat.isDirectory() ||
    stat.ino === 0n ||
    (process.getuid && stat.uid !== BigInt(process.getuid()))
  )
    throw new Error("Invalid installation");
  return createHash("sha256")
    .update(
      JSON.stringify([
        "ocw.desktop.installation.v1",
        process.platform,
        owner,
        realpathSync.native(directory),
        stat.ino.toString(),
      ]),
    )
    .digest("hex");
}

function currentAccount() {
  return process.getuid ? String(process.getuid()) : userInfo().username;
}

export function createControl(previous?: DesktopControl): DesktopControl {
  const bytes = randomBytes(32);
  try {
    return DesktopControl.parse({
      kind: "desktop-control-v1",
      installationId: previous?.installationId ?? randomUUID(),
      generation: (previous?.generation ?? 0) + 1,
      token: bytes.toString("hex"),
    });
  } finally {
    bytes.fill(0);
  }
}

/** The encrypted profile must describe the exact installation and management generation in the receipt. */
export function controlSeal(control: DesktopControl, identity: string) {
  const key = Buffer.from(control.token, "hex");
  try {
    return createHmac("sha256", key)
      .update(
        JSON.stringify(["ocw.desktop.profile.v2", control.installationId, control.generation, identity]),
      )
      .digest("hex");
  } finally {
    key.fill(0);
  }
}

export function currentControl(control: DesktopControl, candidate: unknown) {
  const other = DesktopControl.safeParse(candidate);
  if (
    !other.success ||
    control.installationId !== other.data.installationId ||
    control.generation !== other.data.generation
  )
    return false;
  const left = Buffer.from(control.token, "hex");
  const right = Buffer.from(other.data.token, "hex");
  try {
    return timingSafeEqual(left, right);
  } finally {
    left.fill(0);
    right.fill(0);
  }
}
