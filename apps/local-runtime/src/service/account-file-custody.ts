// ADR-0110. Account-file key custody: the fallback provider for a service host without a
// qualified protected store (ADR-0100). The device key, its public state and the local control
// record live in files owned by the runtime account: 0600 files in one 0700 folder under the OCW
// home, written atomically, never through a symlink. A process running as the same account can
// read them, exactly like the v0.6.8 device token file this replaces (an accepted deviation).
import { createHash, createPrivateKey, createPublicKey, type KeyObject, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  installation,
  registerServiceControlProvider,
  type ServiceControlProvider,
  ServiceControlRecordSchema,
  serviceControlRegistered,
} from "../control-secret.js";
import {
  type ProtectedDeviceProvider,
  protectedSignerSlots,
  type ServiceKeyContext,
  ServiceKeyStateSchema,
  serviceHostProfile,
} from "../device-key-store.js";
import { type PairingAuthority, pairingAuthorityRegistered, registerPairingAuthority } from "../pair.js";

/** The custody folder inside the OCW home. */
export const ACCOUNT_FILE_DIR = "device-key";
const IDENTITY = "identity.json";
const STATE = "state.json";
const CONTROL = "control.json";
const LOCK = "custody.lock";
const MAX_BYTES = 64 * 1024;
const LOCK_WAIT_MS = 5000;

const unavailable = "Protected device key unavailable";
const controlUnavailable = "Protected runtime control unavailable";
function require_(ok: unknown, message = unavailable): asserts ok {
  if (!ok) throw new Error(message);
}

const Identity = z.strictObject({
  version: z.literal(1),
  kind: z.literal("account-file"),
  reference: z.uuid(),
  account: z.string(),
  uid: z.int().positive(),
});

/** The runtime account, never root. The service manager plays no part in this custody. */
export function accountFileProfile() {
  require_(typeof process.getuid === "function" && process.platform !== "win32");
  return serviceHostProfile({
    manager: "none",
    account: userInfo().username,
    uid: process.getuid(),
    kind: "account-file",
    isolation: "same-account",
  });
}

function folder(home: string) {
  return join(home, ACCOUNT_FILE_DIR);
}

/** The folder must be a real directory (never a symlink) owned by this account with mode 0700. */
function checkFolder(dir: string, create: boolean): boolean {
  const uid = process.getuid?.();
  let stat = lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) {
    if (!create) return false;
    mkdirSync(dir, { mode: 0o700 });
    stat = lstatSync(dir);
  }
  require_(
    stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === uid && (stat.mode & 0o7777) === 0o700,
  );
  return true;
}

/** Read a private file without following a symlink. Absent files read as null. */
function readPrivate(path: string): Buffer | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    require_(
      stat.isFile() &&
        stat.nlink === 1 &&
        stat.uid === process.getuid?.() &&
        (stat.mode & 0o7777) === 0o600 &&
        stat.size > 0 &&
        stat.size <= MAX_BYTES,
    );
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

function readJson(path: string): unknown {
  const bytes = readPrivate(path);
  return bytes === null ? null : JSON.parse(bytes.toString("utf8"));
}

/** Temp file (0600, exclusive) → fsync → rename → fsync the folder. Never replaces a symlink target. */
function writePrivate(dir: string, name: string, bytes: Buffer | string, exclusive = false) {
  const target = join(dir, name);
  const existing = lstatSync(target, { throwIfNoEntry: false });
  require_(!existing || (!exclusive && existing.isFile() && !existing.isSymbolicLink()));
  const temp = join(dir, `.${randomUUID()}.tmp`);
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, target);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {}
    throw error;
  }
  const directory = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}

const delay = new Int32Array(new SharedArrayBuffer(4));
function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Serialize every read-modify-write across the daemon and CLI processes of this account. */
function exclusive<T>(dir: string, run: () => T): T {
  const path = join(dir, LOCK);
  const until = Date.now() + LOCK_WAIT_MS;
  let fd: number | undefined;
  while (fd === undefined) {
    try {
      fd = openSync(
        path,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
      writeSync(fd, String(process.pid));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // A lock left by a process that no longer runs is stale.
      let holder = Number.NaN;
      try {
        const lock = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const buffer = Buffer.alloc(16);
          holder = Number(buffer.subarray(0, readSync(lock, buffer)).toString("utf8"));
        } finally {
          closeSync(lock);
        }
      } catch {}
      if (Number.isSafeInteger(holder) && holder > 0 && holder !== process.pid && !alive(holder)) {
        try {
          unlinkSync(path);
        } catch {}
        continue;
      }
      require_(Date.now() < until);
      Atomics.wait(delay, 0, 0, 10);
    }
  }
  try {
    return run();
  } finally {
    closeSync(fd);
    try {
      unlinkSync(path);
    } catch {}
  }
}

const keyName = (id: string) => `key-${z.uuid().parse(id)}.pem`;
const fingerprintOf = (key: KeyObject) => {
  const x = createPublicKey(key).export({ format: "jwk" }).x;
  require_(typeof x === "string");
  return createHash("sha256").update(Buffer.from(x, "base64url")).digest("hex");
};

function loadKey(dir: string, id: string): KeyObject | null {
  const pem = readPrivate(join(dir, keyName(id)));
  if (pem === null) return null;
  try {
    const key = createPrivateKey({ key: pem, format: "pem" });
    require_(key.asymmetricKeyType === "ed25519");
    return key;
  } finally {
    pem.fill(0);
  }
}

type Provider = ProtectedDeviceProvider & { keyStatus(): Promise<"present" | "lost" | "locked"> };

/** The device key provider for one OCW home. Every operation rechecks the folder and files. */
export function accountFileProvider(home: string): Provider {
  const dir = folder(home);
  const guard = <T>(run: () => T): T => {
    try {
      return run();
    } catch {
      throw new Error(unavailable);
    }
  };
  const state = (scope: ServiceKeyContext) => {
    if (!checkFolder(dir, false)) return null;
    const record = ServiceKeyStateSchema.nullable().parse(readJson(join(dir, STATE)));
    if (record) require_(isDeepStrictEqual({ ...record.context }, { ...scope }));
    return record;
  };
  const slot = (scope: ServiceKeyContext, id: string, fingerprint: string) => {
    const current = state(scope);
    const match = [current?.active, current?.pending].find((s) => s?.id === id);
    return !!match && match.fingerprint === fingerprint;
  };
  return Object.freeze<Provider>({
    ...protectedSignerSlots((_scope, id) => ({
      async save(key) {
        guard(() => {
          checkFolder(dir, true);
          exclusive(dir, () =>
            writePrivate(dir, keyName(id), key.export({ type: "pkcs8", format: "pem" }), true),
          );
        });
      },
      async load() {
        return guard(() => {
          require_(checkFolder(dir, false));
          const key = loadKey(dir, id);
          require_(key);
          return key;
        });
      },
    })),
    async attest() {
      return accountFileProfile();
    },
    async keyStatus() {
      try {
        if (!checkFolder(dir, false)) return "locked";
        const identity = Identity.parse(readJson(join(dir, IDENTITY)));
        const record = ServiceKeyStateSchema.nullable().parse(readJson(join(dir, STATE)));
        require_(!record || record.context.reference === identity.reference);
        const active = record?.active;
        if (!active) return "present";
        const key = loadKey(dir, active.id);
        if (!key) return "lost";
        return fingerprintOf(key) === active.fingerprint ? "present" : "locked";
      } catch {
        return "locked";
      }
    },
    async read(scope) {
      return guard(() => state(scope));
    },
    authorize(scope, id, fingerprint) {
      try {
        if (!slot(scope, id, fingerprint)) return false;
        const key = loadKey(dir, id);
        return !!key && fingerprintOf(key) === fingerprint;
      } catch {
        return false;
      }
    },
    async replace(scope, expected, next, retireId) {
      return guard(() => {
        checkFolder(dir, true);
        return exclusive(dir, () => {
          const current = state(scope);
          if ((current?.revision ?? null) !== expected) return false;
          const record = ServiceKeyStateSchema.parse(next);
          require_(isDeepStrictEqual({ ...record.context }, { ...scope }) && record.kind === "account-file");
          writePrivate(dir, STATE, `${JSON.stringify(record)}\n`);
          if (retireId) {
            const used = [record.active?.id, record.pending?.id, record.previous?.id];
            require_(!used.includes(retireId));
            try {
              unlinkSync(join(dir, keyName(retireId)));
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            }
          }
          return true;
        });
      });
    },
  });
}

/** The local control record (ADR-0083) in the same folder. */
export function accountFileControlProvider(home: string): ServiceControlProvider {
  const dir = folder(home);
  const read = (scope: string) => {
    if (!checkFolder(dir, false)) return null;
    const record = ServiceControlRecordSchema.nullable().parse(readJson(join(dir, CONTROL)));
    if (!record || record.scope === scope) return record;
    // ADR-0199: a scope older versions wrote holds the disk's number. While that is still its number, the record is
    // ours as it is. Once it changed, or for any other scope, the record authorizes nobody and counts as missing: only
    // the daemon, under the installation's lease, writes a new credential.
    return installation(home, accountFileProfile(), true) === record.scope ? { ...record, scope } : null;
  };
  return Object.freeze<ServiceControlProvider>({
    async attest() {
      return accountFileProfile();
    },
    async readControl(scope) {
      try {
        return read(scope);
      } catch {
        throw new Error(controlUnavailable);
      }
    },
    async replaceControl(scope, expected, next) {
      try {
        checkFolder(dir, true);
        return exclusive(dir, () => {
          const current = read(scope);
          if ((current?.revision ?? null) !== expected) return false;
          const record = ServiceControlRecordSchema.parse(next);
          require_(record.scope === scope && record.revision !== expected);
          writePrivate(dir, CONTROL, `${JSON.stringify(record)}\n`);
          return true;
        });
      } catch {
        throw new Error(controlUnavailable);
      }
    },
    authorizeControl(scope, revision) {
      try {
        return read(scope)?.revision === revision;
      } catch {
        return false;
      }
    },
  });
}

/** Resolve the custody for a workspace origin. A saved reference must match; only an
 * unreferenced resolution (a first pairing or a legacy self-upgrade) may create one. */
export async function accountFileAuthority(input: {
  home: string;
  origin: string;
  reference?: string | undefined;
}): Promise<PairingAuthority> {
  try {
    const { home, origin } = input;
    const profile = accountFileProfile();
    const dir = folder(home);
    const path = join(dir, IDENTITY);
    let identity = checkFolder(dir, input.reference === undefined)
      ? Identity.nullable().parse(readJson(path))
      : null;
    if (!identity) {
      require_(input.reference === undefined);
      exclusive(dir, () => {
        identity = Identity.nullable().parse(readJson(path));
        if (identity) return;
        identity = {
          version: 1,
          kind: "account-file",
          reference: randomUUID(),
          account: profile.account,
          uid: profile.uid,
        };
        writePrivate(dir, IDENTITY, `${JSON.stringify(identity)}\n`, true);
      });
    }
    const saved = Identity.parse(identity);
    require_(
      saved.account === profile.account &&
        saved.uid === profile.uid &&
        (input.reference === undefined || input.reference === saved.reference),
    );
    const provider = accountFileProvider(home);
    const context: ServiceKeyContext = Object.freeze({
      manager: profile.manager,
      account: profile.account,
      uid: profile.uid,
      reference: saved.reference,
      origin: new URL(origin).origin,
      clientId: "ocw-runtime",
    });
    return { context, provider, keyStatus: () => provider.keyStatus() };
  } catch {
    throw new Error(unavailable);
  }
}

/**
 * Called once by the CLI entry for an ordinary (non-issued) invocation. A host that already has a
 * qualified supervisor (the ADR-0100 profile, an embedding desktop) keeps it: this never replaces a
 * registration. Nothing is read or written until a command resolves the authority.
 */
export function registerAccountFileCustody(home: string): boolean {
  if (process.platform === "win32" || typeof process.getuid !== "function" || process.getuid() === 0)
    return false;
  if (pairingAuthorityRegistered() || serviceControlRegistered()) return false;
  registerPairingAuthority(async (input) => {
    if (input.home !== home) throw new Error(unavailable);
    return accountFileAuthority(input);
  });
  const control = accountFileControlProvider(home);
  registerServiceControlProvider(async (root) => {
    if (root !== home) throw new Error(controlUnavailable);
    return control;
  });
  return true;
}
