// ADR-0100. Only the independently provisioned supervisor owns this module.
// The issued CLI receives purpose-specific operations over its private channel.
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  randomUUID,
} from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { DEVICE_GRANT_SECONDS, DeviceFingerprint, type DeviceProofChallenge } from "@ocw/contracts";
import { z } from "zod";
import { installation, type ServiceControlProvider, ServiceControlRecordSchema } from "../control-secret.js";
import {
  type ProtectedDeviceProvider,
  protectedSignerSlots,
  type ServiceKeyContext,
  ServiceKeyContextSchema,
  type ServiceKeyState,
  ServiceKeyStateSchema,
  serviceHostProfile,
} from "../device-key-store.js";
import type { DeviceSigner } from "../device-signer.js";

export type LinuxDeviceOperation =
  | keyof ProtectedDeviceProvider
  | keyof ServiceControlProvider
  | Exclude<keyof DeviceSigner, "publicKey" | "fingerprint">
  | "bootstrap"
  | "keyStatus";

export interface LinuxDeviceCustody {
  readonly context: ServiceKeyContext;
  readonly home: string;
  readonly stateDir: string;
  readonly installationId: string;
  /** Fresh copy of the manager credential. Only the supervisor can resolve it. */
  credential(): Buffer;
  /** Serialize across all clients and supervisor instances, including during restart. */
  exclusive<T>(run: () => T): T;
  /** Recheck the live caller, enforcing policy, command, release and custody.
   * Bootstrap needs its own administrator grant. replaceControl requires the owner's lease. */
  check(operation: LinuxDeviceOperation): boolean;
  confirmedLoss?(fingerprint: string): boolean;
}

const unavailable = "Protected device key unavailable";
function requireAccess(ok: unknown): asserts ok {
  if (!ok) throw new Error(unavailable);
}

const WrappedSlot = z.strictObject({ id: z.uuid(), fingerprint: DeviceFingerprint, key: z.base64url() });
const Device = z.strictObject({
  state: ServiceKeyStateSchema.nullable(),
  slots: z.array(WrappedSlot).max(2),
  staged: WrappedSlot.nullable(),
  proved: z.boolean(),
});
type Device = z.infer<typeof Device>;
const Envelope = z.strictObject({ transaction: z.uuid(), device: z.base64url(), control: z.base64url() });
const dataFile = "protected-state";
const maxBytes = 64 * 1024;

function location(custody: LinuxDeviceCustody) {
  const { stateDir, home } = custody;
  const context = ServiceKeyContextSchema.parse(custody.context);
  const { manager, account, uid } = context;
  requireAccess(manager === "systemd-system" && context.clientId === "ocw-runtime");
  const profile = serviceHostProfile({
    manager,
    account,
    uid,
    isolation: "restricted-helper",
    kind: "systemd-encrypted",
  });
  const root = lstatSync(stateDir, { bigint: true });
  requireAccess(
    root.isDirectory() && root.ino && root.uid === BigInt(uid) && (root.mode & 0o7777n) === 0o700n,
  );
  requireAccess(
    realpathSync.native(home) === home &&
      realpathSync.native(stateDir) === stateDir &&
      home !== stateDir &&
      !stateDir.startsWith(home + sep) &&
      !home.startsWith(stateDir + sep),
  );
  const scope = installation(home, profile);
  const binding = JSON.stringify([
    "ocw.linux.store.v1",
    z.uuid().parse(custody.installationId),
    context,
    scope,
    stateDir,
    root.dev.toString(),
    root.ino.toString(),
  ]);
  return { profile, context, scope, binding, stateDir };
}

/** A different authenticated domain for each slot, the public index and the
 * management record. Both index and control must belong to one commit. */
function encryption(secret: Buffer, binding: string) {
  const derive = (domain: string) => createHmac("sha256", secret).update(binding).update(domain).digest();
  return {
    seal(domain: string, bytes: Buffer) {
      const key = derive(domain);
      try {
        const nonce = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: 16 });
        return Buffer.concat([nonce, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]).toString(
          "base64url",
        );
      } finally {
        key.fill(0);
        bytes.fill(0);
      }
    },
    unseal(domain: string, value: string) {
      const key = derive(domain);
      try {
        const bytes = Buffer.from(value, "base64url");
        requireAccess(bytes.length > 28 && bytes.toString("base64url") === value);
        const cipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12), { authTagLength: 16 });
        cipher.setAuthTag(bytes.subarray(-16));
        const plain = cipher.update(bytes.subarray(12, -16));
        try {
          cipher.final();
          return plain;
        } catch {
          plain.fill(0);
          throw new Error(unavailable);
        }
      } finally {
        key.fill(0);
      }
    },
  };
}

function decode(bytes: Buffer): unknown {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } finally {
    bytes.fill(0);
  }
}

function read(dir: string) {
  const fd = openSync(join(dir, dataFile), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    requireAccess(
      file.isFile() &&
        file.nlink === 1 &&
        file.uid === process.getuid?.() &&
        (file.mode & 0o7777) === 0o600 &&
        file.size > 0 &&
        file.size <= maxBytes,
    );
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

function persist(dir: string, image: Buffer) {
  requireAccess(image.length <= maxBytes);
  const directory = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  const temp = join(dir, randomUUID());
  let staged = false;
  try {
    const fd = openSync(temp, "wx", 0o600);
    staged = true;
    try {
      writeFileSync(fd, image);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      renameSync(temp, join(dir, dataFile));
      staged = false;
      fsyncSync(directory);
    } catch {
      // An interrupted acknowledgement can follow a committed rename.
      // Never replay the write or fall back to an empty installation.
      requireAccess(read(dir).equals(image));
      fsyncSync(directory);
    }
  } finally {
    closeSync(directory);
    if (staged) unlinkSync(temp);
  }
}

type Store = ReturnType<typeof location> &
  ReturnType<typeof encryption> & {
    device: Device;
    control: z.infer<typeof ServiceControlRecordSchema> | null;
  };

function access<T>(
  custody: LinuxDeviceCustody,
  op: LinuxDeviceOperation,
  run: (store: Store) => T,
  write = false,
): T {
  try {
    return custody.exclusive(() => {
      requireAccess(custody.check(op) === true);
      const target = location(custody);
      const { stateDir, binding } = target;
      const secret = custody.credential();
      try {
        requireAccess(Buffer.isBuffer(secret) && secret.length === 32);
        const crypto = encryption(secret, binding);
        const store: Store = {
          ...target,
          ...crypto,
          device: { state: null, slots: [], staged: null, proved: false },
          control: null,
        };
        if (op === "bootstrap") requireAccess(readdirSync(stateDir).length === 0);
        else {
          const image = Envelope.parse(decode(read(stateDir)));
          store.device = Device.parse(decode(crypto.unseal(`device:${image.transaction}`, image.device)));
          store.control = ServiceControlRecordSchema.nullable().parse(
            decode(crypto.unseal(`control:${image.transaction}`, image.control)),
          );
          requireAccess(!store.control || store.control.scope === target.scope);
          if (store.device.state)
            requireAccess(isDeepStrictEqual(store.device.state.context, target.context));
        }
        const result = run(store);
        requireAccess(custody.check(op) === true && location(custody).binding === binding);
        if (write && result !== false) {
          const transaction = randomUUID();
          const device = crypto.seal(`device:${transaction}`, Buffer.from(JSON.stringify(store.device)));
          const control = crypto.seal(`control:${transaction}`, Buffer.from(JSON.stringify(store.control)));
          persist(stateDir, Buffer.from(JSON.stringify({ transaction, device, control })));
          requireAccess(custody.check(op) === true);
        }
        return result;
      } finally {
        secret.fill(0);
      }
    });
  } catch {
    throw new Error(op.endsWith("Control") ? "Protected runtime control unavailable" : unavailable);
  }
}

/** Separate one-time supervisor operation. A normal open can never bootstrap. */
export function provisionLinuxDeviceStore(custody: LinuxDeviceCustody): void {
  access(custody, "bootstrap", () => undefined, true);
}

function matchesScope(store: Store, scope: ServiceKeyContext) {
  requireAccess(isDeepStrictEqual(store.context, scope));
}

type Slot = NonNullable<ServiceKeyState["pending"]>;
function sameSlot(a: Slot, b: Slot) {
  return a.id === b.id && a.fingerprint === b.fingerprint && a.generation === b.generation;
}

/** The helper accepts only the transitions made by serviceDeviceKeys. The
 * previous key is retained for recovery until the signed reconnect succeeds. */
function advance(custody: LinuxDeviceCustody, device: Device, next: ServiceKeyState, retireId?: string) {
  const old = device.state;
  const active = old?.active;
  const pending = old?.pending;
  requireAccess(next.kind === "systemd-encrypted" && next.revision !== old?.revision);
  if (old?.previous) {
    requireAccess(
      retireId === old.previous.id &&
        !next.previous &&
        !next.pending &&
        isDeepStrictEqual(active, next.active),
    );
    device.slots = device.slots.filter((slot) => slot.id !== retireId);
  } else if (!pending) {
    const staged = device.staged;
    requireAccess(
      retireId === undefined &&
        !next.previous &&
        !next.pending?.recovery &&
        next.pending &&
        isDeepStrictEqual(active, next.active) &&
        staged &&
        next.pending.id === staged.id &&
        next.pending.fingerprint === staged.fingerprint &&
        next.pending.generation === (active?.generation ?? 0) + 1,
    );
    device.slots.push(staged);
    device.staged = null;
  } else if (next.pending) {
    const recovery = next.pending.recovery;
    requireAccess(
      retireId === undefined &&
        !next.previous &&
        isDeepStrictEqual(active, next.active) &&
        sameSlot(pending, next.pending),
    );
    if (!recovery) {
      requireAccess(pending.recovery && pending.recovery.approvalId !== active?.recovery.approvalId);
      device.proved = false;
    } else {
      requireAccess(
        recovery.clientId === next.context.clientId &&
          recovery.generation === pending.generation &&
          recovery.fingerprint === pending.fingerprint &&
          (!pending.recovery || isDeepStrictEqual(pending.recovery, recovery)),
      );
      if (active) {
        const current = active.recovery;
        requireAccess(
          recovery.organizationId === current.organizationId &&
            recovery.ownerUserId === current.ownerUserId &&
            recovery.deviceId === current.deviceId &&
            (current.approvalId !== recovery.approvalId) ===
              (custody.confirmedLoss?.(current.fingerprint) === true),
        );
      }
    }
  } else {
    requireAccess(
      retireId === undefined && device.proved && pending.recovery && isDeepStrictEqual(pending, next.active),
    );
    requireAccess(active ? next.previous && sameSlot(active, next.previous) : !next.previous);
    device.proved = false;
  }
  device.state = next;
}

function authorized(custody: LinuxDeviceCustody, device: Device, id: string, fingerprint: string) {
  const state = device.state;
  const slot = state?.active?.id === id ? state.active : state?.pending;
  requireAccess(
    custody.check("authorize") === true &&
      slot &&
      slot.id === id &&
      slot.fingerprint === fingerprint &&
      device.slots.some((key) => key.id === id && key.fingerprint === fingerprint) &&
      (!custody.confirmedLoss || custody.confirmedLoss(fingerprint) === false),
  );
  return slot;
}

function allowProof(
  custody: LinuxDeviceCustody,
  state: ServiceKeyState,
  slot: Slot,
  c: DeviceProofChallenge,
  role?: "current" | "candidate",
) {
  const { active, pending } = state;
  const r = slot.recovery;
  const now = Date.now();
  requireAccess(
    r &&
      c.expiresAt > now &&
      c.expiresAt <= now + DEVICE_GRANT_SECONDS * 1000 &&
      c.organizationId === r.organizationId &&
      c.ownerUserId === r.ownerUserId &&
      (!("deviceId" in c) || c.deviceId === r.deviceId) &&
      (!("approvalId" in c) || c.approvalId === r.approvalId),
  );
  switch (c.purpose) {
    case "new":
    case "upgrade":
      requireAccess(
        !active &&
          slot === pending &&
          c.generation === r.generation &&
          (c.purpose !== "new" || c.enrollmentId === r.approvalId),
      );
      return;
    case "replace_lost_key":
      requireAccess(
        active &&
          slot === pending &&
          c.oldFingerprint === active.fingerprint &&
          c.generation === active.generation &&
          c.nextGeneration === r.generation &&
          custody.confirmedLoss?.(active.fingerprint) === true,
      );
      return;
    case "rotation":
      requireAccess(
        active &&
          pending &&
          pending.recovery?.approvalId === active.recovery.approvalId &&
          c.oldFingerprint === active.fingerprint &&
          c.fingerprint === pending.fingerprint &&
          c.generation === active.generation &&
          c.nextGeneration === pending.generation &&
          slot === (role === "current" ? active : pending) &&
          (!custody.confirmedLoss || custody.confirmedLoss(active.fingerprint) === false),
      );
      return;
    case "socket":
      requireAccess(slot === active && c.generation === r.generation);
      return;
    case "exchange":
      // confirmDeviceKey exchanges the pending *replacement* before promotion.
      requireAccess(active && c.generation === r.generation);
      return;
    case "recovery":
      requireAccess(c.generation === r.generation);
      return;
  }
}

function guarded(
  custody: LinuxDeviceCustody,
  scope: ServiceKeyContext,
  id: string,
  revision: string | null,
  signer: DeviceSigner,
) {
  const { publicKey, fingerprint } = signer;
  const issue = (
    op: LinuxDeviceOperation,
    challenge: DeviceProofChallenge,
    sign: () => ReturnType<DeviceSigner["signExchange"]>,
    role?: "current" | "candidate",
  ) =>
    access(
      custody,
      op,
      (store) => {
        matchesScope(store, scope);
        const { device } = store;
        const slot = authorized(custody, device, id, fingerprint);
        requireAccess(device.state && device.state.revision === revision);
        allowProof(custody, device.state, slot, challenge, role);
        const proof = sign();
        // Remember only that this exact pending revision produced its proof.
        // The authenticated client still verifies the workspace's response.
        if (
          slot === device.state.pending &&
          (op === "signEnrollment" || op === "signRecovery" || op === "signRotation")
        )
          device.proved = true;
        return proof;
      },
      op === "signEnrollment" || op === "signRecovery" || op === "signRotation",
    );
  return Object.freeze<DeviceSigner>({
    publicKey,
    fingerprint,
    signEnrollment: (c, at) => issue("signEnrollment", c, () => signer.signEnrollment(c, at)),
    signRecovery: (c, at) => issue("signRecovery", c, () => signer.signRecovery(c, at)),
    signExchange: (c, at) => issue("signExchange", c, () => signer.signExchange(c, at)),
    signSocket: (c, jwt, at) => issue("signSocket", c, () => signer.signSocket(c, jwt, at)),
    signRotation: (c, role, at) => issue("signRotation", c, () => signer.signRotation(c, role, at), role),
  });
}

type LinuxDeviceProvider = ProtectedDeviceProvider &
  ServiceControlProvider & {
    keyStatus(): Promise<"present" | "locked" | "lost">;
  };

export function createLinuxDeviceProvider(custody: LinuxDeviceCustody): LinuxDeviceProvider {
  async function signer(scope: ServiceKeyContext, id: string, expected?: string) {
    let revision: string | null = null;
    function canStage(store: Store) {
      matchesScope(store, scope);
      const { state } = store.device;
      requireAccess(
        z.uuid().safeParse(id).success && !state?.pending && !state?.previous && state?.active?.id !== id,
      );
    }
    const slots = protectedSignerSlots(() => ({
      async save(key) {
        access(
          custody,
          "create",
          (store) => {
            canStage(store);
            const raw = createPublicKey(key).export({ format: "jwk" }).x;
            requireAccess(raw);
            const fingerprint = createHash("sha256").update(Buffer.from(raw, "base64url")).digest("hex");
            requireAccess(fingerprint !== store.device.state?.active?.fingerprint);
            store.device.staged = {
              id,
              fingerprint,
              key: store.seal(`slot:${id}`, key.export({ type: "pkcs8", format: "der" })),
            };
          },
          true,
        );
      },
      async load() {
        return access(custody, expected === undefined ? "create" : "open", (store) => {
          matchesScope(store, scope);
          const { device } = store;
          if (expected !== undefined) {
            authorized(custody, device, id, expected);
            revision = device.state!.revision;
          }
          const data = expected === undefined ? device.staged : device.slots.find((slot) => slot.id === id);
          requireAccess(data?.id === id);
          const key = store.unseal(`slot:${id}`, data.key);
          try {
            return createPrivateKey({ key, format: "der", type: "pkcs8" });
          } finally {
            key.fill(0);
          }
        });
      },
    }));
    try {
      // Refuse a missing or locked installation before even generating a candidate.
      if (expected === undefined) access(custody, "create", canStage);
      const result = await (expected === undefined
        ? slots.create(scope, id)
        : slots.open(scope, id, expected));
      return guarded(custody, scope, id, revision, result);
    } catch {
      throw new Error(unavailable);
    }
  }
  return Object.freeze<LinuxDeviceProvider>({
    async attest() {
      return access(custody, "attest", (store) => store.profile);
    },
    async keyStatus() {
      try {
        return access(custody, "keyStatus", ({ device }) =>
          device.state?.active && custody.confirmedLoss?.(device.state.active.fingerprint) === true
            ? ("lost" as const)
            : ("present" as const),
        );
      } catch {
        return "locked";
      }
    },
    async read(scope) {
      return access(custody, "read", (store) => {
        matchesScope(store, scope);
        return store.device.state;
      });
    },
    create: (scope, id) => signer(scope, id),
    async open(scope, id, fingerprint) {
      requireAccess(DeviceFingerprint.safeParse(fingerprint).success);
      return signer(scope, id, fingerprint);
    },
    authorize(scope, id, fingerprint) {
      try {
        return access(custody, "authorize", (store) => {
          matchesScope(store, scope);
          authorized(custody, store.device, id, fingerprint);
          return true;
        });
      } catch {
        return false;
      }
    },
    async replace(scope, expected, next, retireId) {
      return access(
        custody,
        "replace",
        (store) => {
          matchesScope(store, scope);
          if ((store.device.state?.revision ?? null) !== expected) return false;
          const record = ServiceKeyStateSchema.parse(next);
          matchesScope(store, record.context);
          advance(custody, store.device, record, retireId);
          return true;
        },
        true,
      );
    },
    async readControl(scope) {
      return access(custody, "readControl", (store) => {
        requireAccess(store.scope === scope);
        return store.control;
      });
    },
    async replaceControl(scope, expected, next) {
      return access(
        custody,
        "replaceControl",
        (store) => {
          requireAccess(scope === store.scope);
          if ((store.control?.revision ?? null) !== expected) return false;
          const record = ServiceControlRecordSchema.parse(next);
          const prior = store.control?.credential;
          requireAccess(
            record.scope === scope &&
              record.revision !== expected &&
              record.credential.generation === (prior?.generation ?? 0) + 1 &&
              (!prior ||
                (prior.installationId === record.credential.installationId &&
                  prior.token !== record.credential.token)),
          );
          store.control = record;
          return true;
        },
        true,
      );
    },
    authorizeControl(scope, revision) {
      try {
        return access(
          custody,
          "authorizeControl",
          (store) => store.scope === scope && !!store.control && store.control.revision === revision,
        );
      } catch {
        return false;
      }
    },
  });
}
