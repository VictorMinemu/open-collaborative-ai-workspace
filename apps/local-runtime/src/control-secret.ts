import { createHash, randomBytes, randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import type { LocalControlAuthority } from "@ocw/contracts/local-control-proof";
import { z } from "zod";
import { type ProtectedDeviceProvider, serviceHostProfile } from "./device-key-store.js";
import type { InstallationLease } from "./singleton.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const RecordSchema = z.strictObject({
  revision: z.uuid(),
  scope: digest,
  credential: z.strictObject({
    kind: z.literal("service-control-v1"),
    installationId: z.uuid(),
    generation: z.int().positive(),
    token: digest,
  }),
});

export { RecordSchema as ServiceControlRecordSchema };
export type ServiceControlRecord = Readonly<z.infer<typeof RecordSchema>>;

/** Separate slot in the protected host provider. The provider checks its
 * caller and the current revision for every read, commit and proof step.
 * Only a never-provisioned slot may return null. Locks and loss must fail. */
export interface ServiceControlProvider extends Pick<ProtectedDeviceProvider, "attest"> {
  readControl(scope: string): Promise<unknown>;
  replaceControl(scope: string, expected: string | null, next: ServiceControlRecord): Promise<boolean>;
  authorizeControl(scope: string, revision: string): boolean;
}
type Supervisor = (home: string) => Promise<ServiceControlProvider | null>;
let supervisor: Supervisor | undefined;
const unavailable = () => new Error("Protected runtime control unavailable");

/** Called once by the trusted host. No registration is inferred from
 * configuration, a device key, a file in the installation or an environment. */
export function serviceControlRegistered() {
  return supervisor !== undefined;
}

export function registerServiceControlProvider(resolve: Supervisor) {
  if (supervisor) throw unavailable();
  supervisor = resolve;
}

/**
 * What one local control record belongs to. ADR-0199: the record of an `account-file` host lives inside the installation
 * itself, so its device number, which changes when the disk is mounted again, proves nothing and is left out. `mounted`
 * gives the scope older versions wrote, with that number. The qualified Linux profile keeps it: its protected store
 * and its reviewed release are sealed with it.
 */
export function installation(
  home: string,
  profile: ReturnType<typeof serviceHostProfile>,
  mounted = profile.kind !== "account-file",
) {
  const root = lstatSync(home, { bigint: true });
  if (
    !root.isDirectory() ||
    !root.ino ||
    !process.getuid ||
    profile.uid !== process.getuid() ||
    root.uid !== BigInt(profile.uid) ||
    (root.mode & 0o7777n) !== 0o700n ||
    profile.account !== userInfo().username
  )
    throw unavailable();
  return createHash("sha256")
    .update(
      JSON.stringify([
        mounted ? "ocw.service.control.v1" : "ocw.service.control.v2",
        process.platform,
        profile.manager,
        profile.account,
        profile.uid,
        profile.kind,
        profile.isolation,
        profile.executionUid ?? null,
        realpathSync.native(home),
        ...(mounted ? [root.dev.toString()] : []),
        root.ino.toString(),
      ]),
    )
    .digest("hex");
}

async function resolve(
  home: string,
  lease?: InstallationLease,
  rotate = false,
): Promise<LocalControlAuthority> {
  try {
    lease?.check();
    const store = await supervisor?.(home);
    if (!store) throw unavailable();
    const profile = serviceHostProfile(await store.attest());
    const scope = installation(home, profile);
    const read = async () => {
      const record = RecordSchema.nullable().parse(await store.readControl(scope));
      if (record && (record.scope !== scope || store.authorizeControl(scope, record.revision) !== true))
        throw unavailable();
      return record;
    };
    let current = await read();
    if (!current || rotate) {
      if (!lease || lease.home !== home || (!current && rotate)) throw unavailable();
      lease.check();
      const bytes = randomBytes(32);
      try {
        const next = RecordSchema.parse({
          revision: randomUUID(),
          scope,
          credential: {
            kind: "service-control-v1",
            installationId: current?.credential.installationId ?? randomUUID(),
            generation: (current?.credential.generation ?? 0) + 1,
            token: bytes.toString("hex"),
          },
        });
        if ((await store.replaceControl(scope, current?.revision ?? null, next)) !== true)
          throw unavailable();
        current = await read();
        if (
          !current ||
          current.revision !== next.revision ||
          current.credential.installationId !== next.credential.installationId ||
          current.credential.generation !== next.credential.generation ||
          current.credential.token !== next.credential.token
        )
          throw unavailable();
      } finally {
        bytes.fill(0);
      }
    }
    const { revision, credential } = current;
    Object.freeze(credential);
    const control = () => {
      try {
        lease?.check();
        return installation(home, profile) === scope && store.authorizeControl(scope, revision) === true
          ? credential
          : null;
      } catch {
        return null;
      }
    };
    if (!control()) throw unavailable();
    return { control };
  } catch {
    throw unavailable();
  }
}

/** A probe is read-only. Provision or rotate only under the daemon's lease. */
export const serviceControlAuthority = (home: string) => resolve(home);
export const provisionServiceControl = (lease: InstallationLease) => resolve(lease.home, lease);
export const rotateServiceControl = (lease: InstallationLease) => resolve(lease.home, lease, true);
