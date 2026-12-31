// Main alone owns safeStorage ciphertext. An unreadable binding never authorizes creating a new device.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, type Stats } from "node:fs";
import { link, mkdir, open, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { DeviceFingerprint, type DeviceGrantBinding, type DeviceGrantRecoveryRequest } from "@ocw/contracts";
import { z } from "zod";
import {
  DESKTOP_CLIENT_ID,
  DesktopBinding,
  type DesktopControl,
  DesktopIdentity,
  DesktopOrigin,
  DesktopRecovery,
  desktopFingerprint,
  desktopKey,
  desktopSigner,
  encodeDesktopKey,
  FolderPairingId,
  legacyPairingId,
  PrivateKeyBytes,
} from "../../../local-runtime/src/desktop-identity.js";
import { createDeviceSigner } from "../../../local-runtime/src/device-signer.js";
import type { DesktopStorageState } from "../shared/runtime-state";
import {
  ControlFile,
  ControlReceipt,
  controlSeal,
  createControl,
  currentControl,
  installationScope,
} from "./control-authority";
import { LoginItemRecord } from "./login-item";
import { QuickShortcutId } from "./quick-shortcut";
import { UpdateChannel } from "./update-channel";

export interface TokenCipher {
  isAvailable(): boolean;
  backend?(): string;
  encrypt(plain: string): Buffer;
  decrypt(cipher: Buffer): string;
}

/** Linux safeStorage backends backed by a real keyring. `basic_text` is weak; any other backend is unavailable. */
export const STRONG_LINUX_KEYRINGS: readonly string[] = [
  "gnome_libsecret",
  "kwallet",
  "kwallet5",
  "kwallet6",
];

const Intent = z.enum(["new", "upgrade", "replace_lost_key"]);
const Pairing = z.strictObject({
  apiUrl: DesktopOrigin,
  webUrl: DesktopOrigin,
  deviceName: z.string().trim().min(1).max(80),
  intent: Intent,
});
export type DesktopPairing = z.infer<typeof Pairing>;
const Draft = Pairing.extend({ intent: z.enum([...Intent.options, "rotation"]) });
const Pending = Draft.extend({
  pairingId: FolderPairingId,
  generation: DesktopRecovery.shape.generation,
  privateKey: PrivateKeyBytes,
  fingerprint: DeviceFingerprint,
  recovery: DesktopRecovery.optional(),
});
const unavailable = "Secure storage is unavailable. Unlock the system keyring and try again.";
function requireStore(condition: unknown): asserts condition {
  if (!condition) throw new Error(unavailable);
}
/** A plain file name (no folder, no separator), as the AppImage's file name is kept (07.13.1, Pitfall 6). */
const FileName = z.string().regex(/^[^/\\]{1,255}$/);
/** A plain app version (`0.5.3`, `0.5.3-rc.1`), bounded. */
const AppVersion = z
  .string()
  .max(64)
  .regex(/^\d{1,9}\.\d{1,9}\.\d{1,9}(?:-[0-9A-Za-z.-]+)?$/);

const Ciphertext = z.base64().min(4).max(32768).nullable().default(null);
const StoredConfig = z.object({
  version: z.union([z.literal(1), z.literal(2)]),
  webUrl: z.string().nullable().default(null),
  apiUrl: z.string().nullable().default(null),
  deviceId: z.string().nullable().default(null),
  organizationId: z.string().nullable().default(null),
  deviceName: z.string().nullable().default(null),
  /** base64 safeStorage ciphertext of the device token. */
  encryptedToken: Ciphertext,
  encryptedPending: Ciphertext,
  encryptedBinding: Ciphertext,
  encryptedKey: Ciphertext,
  encryptedSeal: Ciphertext,
  legacyRetired: z.boolean().default(false),
  revoked: z.boolean().default(false),
  onboarded: z.boolean().default(false),
  quickChatShortcut: QuickShortcutId.optional().catch(undefined),
  /**
   * 07.13.1 (Pitfall 6): the AppImage's file name at the last start, so a renamed file after an update is announced
   * once. A file name only, never its folder; an unreadable value is dropped on its own, never the other settings.
   */
  lastAppImageName: FileName.optional().catch(undefined),
  /** Review IN-07: the app's version at the last start; the AppImage rename notice follows a real update only. */
  lastAppVersion: AppVersion.optional().catch(undefined),
  /**
   * ADR-0109: the update channel this installation follows, set only from the tray / Runtime menu. Absent or
   * unreadable: the installed build's own channel.
   */
  updateChannel: UpdateChannel.optional().catch(undefined),
  /** What the app last saw of "Open at login" (login-item.ts). The system holds the setting itself. */
  loginItem: LoginItemRecord.optional().catch(undefined),
});
export type StoredConfig = z.infer<typeof StoredConfig>;

const initial = () => StoredConfig.parse({ version: 1 });
const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
class ProtectedFailure extends Error {
  constructor(readonly state: "weak" | "unavailable" | "locked") {
    super(unavailable);
  }
}

/** A key, a pending request or a binding: never stored on a weak (`basic_text`) backend. */
const signedMaterial = (data: StoredConfig) =>
  !!(data.encryptedBinding || data.encryptedPending || data.encryptedKey);

/** Distinguish an absent private key from a different protected enrollment. */
function identitySeal(data: StoredConfig) {
  return digest(
    JSON.stringify([
      data.apiUrl,
      data.webUrl,
      data.deviceId,
      data.organizationId,
      data.encryptedToken,
      data.encryptedBinding,
      data.encryptedPending,
      data.legacyRetired,
      data.revoked,
    ]),
  );
}

export class ConfigStore {
  private data: StoredConfig = initial();
  private damaged = false;
  private revision: string | null = null;
  private stale = false;
  private rejected: string | null = null;
  private receipt: string | null = null;
  private readonly controlFile: string;
  private writes = Promise.resolve();
  readonly file: string;

  constructor(
    userDataDir: string,
    private readonly cipher: TokenCipher,
    private readonly account?: () => string,
  ) {
    this.file = join(userDataDir, "desktop.json");
    this.controlFile = join(userDataDir, "desktop.control");
  }

  private checkFile(stat: Stats, file: string) {
    requireStore(
      stat.isFile() &&
        stat.nlink === 1 &&
        stat.size <= 128 * 1024 &&
        (!process.getuid || process.getuid() === stat.uid),
    );
    if (file === this.controlFile && process.platform !== "win32") requireStore((stat.mode & 0o077) === 0);
  }

  private async readBytes(file = this.file) {
    const handle = await open(file, readFlags);
    try {
      this.checkFile(await handle.stat(), file);
      return await handle.readFile();
    } finally {
      await handle.close();
    }
  }

  /** Supervisor retries are synchronous and may run long after the last startup probe. */
  currentInstallation() {
    const read = (file: string) => {
      const fd = openSync(file, readFlags);
      try {
        this.checkFile(fstatSync(fd), file);
        return readFileSync(fd);
      } finally {
        closeSync(fd);
      }
    };
    try {
      this.stale =
        digest(read(this.file)) !== this.revision ||
        (this.data.version === 2 && read(this.controlFile).toString() !== this.receipt);
    } catch {
      this.stale = true;
    }
    return !this.stale;
  }

  private async read() {
    const bytes = await this.readBytes();
    requireStore(this.revision === digest(bytes));
    return StoredConfig.parse(JSON.parse(bytes.toString()));
  }

  async load() {
    return this.serial(async () => {
      const existing = this.revision !== null;
      try {
        this.receipt = await this.readReceipt();
      } catch {
        this.damaged = true;
        return;
      }
      try {
        const bytes = await this.readBytes();
        const parsed = StoredConfig.parse(JSON.parse(bytes.toString()));
        this.data = parsed;
        this.revision = digest(bytes);
        this.stale = false;
        this.damaged = false;
      } catch (error) {
        this.data = initial();
        this.damaged = existing || (error as NodeJS.ErrnoException).code !== "ENOENT";
      }
    });
  }

  get config(): Readonly<StoredConfig> {
    return this.data;
  }
  get paired() {
    return !!(this.data.encryptedToken || this.data.encryptedBinding);
  }

  /**
   * Returns true when the backend is Linux's weak `basic_text`. ADR-0104 transition mode (v0.7.0): v0.6.8 stored its
   * device token with any available backend, so a store holding no signed material (a v0.6.8 token, or nothing) may
   * still be read and sealed there, keeping the legacy token path open. Signed material (`signed`, the default) is
   * always refused on it: no key, pending request or binding is ever stored with `basic_text`.
   */
  private protectedStore(signed = true): boolean {
    requireStore(!this.damaged);
    try {
      if (!this.cipher.isAvailable()) throw new ProtectedFailure("unavailable");
      const backend = this.cipher.backend?.();
      if (backend === "basic_text") {
        if (signed) throw new ProtectedFailure("weak");
        return true;
      }
      if (this.cipher.backend && !STRONG_LINUX_KEYRINGS.includes(backend ?? ""))
        throw new ProtectedFailure("unavailable");
    } catch (error) {
      throw error instanceof ProtectedFailure ? error : new ProtectedFailure("unavailable");
    }
    return false;
  }

  private decrypt(value: string) {
    this.protectedStore(signedMaterial(this.data));
    const bytes = Buffer.from(value, "base64");
    try {
      return this.cipher.decrypt(bytes);
    } catch {
      throw new ProtectedFailure("locked");
    } finally {
      bytes.fill(0);
    }
  }

  private encrypt(plain: string) {
    this.protectedStore(signedMaterial(this.data));
    const encrypted = this.cipher.encrypt(plain);
    requireStore(encrypted.length > 0 && !encrypted.equals(Buffer.from(plain)));
    const value = encrypted.toString("base64");
    requireStore(this.decrypt(value) === plain);
    return value;
  }

  private pending(data = this.data) {
    if (!data.encryptedPending) return null;
    const entry = Pending.parse(JSON.parse(this.decrypt(data.encryptedPending)));
    requireStore(
      entry.apiUrl === data.apiUrl &&
        entry.webUrl === data.webUrl &&
        desktopFingerprint(entry.privateKey) === entry.fingerprint,
    );
    const r = entry.recovery;
    if (r)
      requireStore(
        r.fingerprint === entry.fingerprint &&
          r.generation === entry.generation &&
          (!data.deviceId || r.deviceId === data.deviceId) &&
          (!data.organizationId || r.organizationId === data.organizationId),
      );
    return entry;
  }

  private binding(data = this.data) {
    if (!data.encryptedBinding) {
      requireStore(!data.encryptedKey);
      return null;
    }
    const entry = DesktopBinding.parse(JSON.parse(this.decrypt(data.encryptedBinding)));
    requireStore(
      !data.encryptedToken &&
        entry.webUrl === data.webUrl &&
        entry.apiUrl === data.apiUrl &&
        entry.recovery.deviceId === data.deviceId &&
        entry.recovery.organizationId === data.organizationId,
    );
    if (data.encryptedKey)
      requireStore(desktopFingerprint(this.decrypt(data.encryptedKey)) === entry.recovery.fingerprint);
    return entry;
  }

  private async readReceipt() {
    try {
      const raw = (await this.readBytes(this.controlFile)).toString();
      requireStore(JSON.stringify(ControlFile.parse(JSON.parse(raw))) === raw);
      return raw;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new Error(unavailable);
    }
  }

  private openReceipt() {
    if (!this.receipt) return null;
    const file = ControlFile.parse(JSON.parse(this.receipt));
    const receipt = ControlReceipt.parse(JSON.parse(this.decrypt(file.encrypted)));
    requireStore(receipt.scope === installationScope(dirname(this.file), this.account));
    return receipt;
  }

  private activeControl() {
    const receipt = this.openReceipt();
    if (!receipt) return null;
    if (receipt.phase !== "ready") throw new ProtectedFailure("locked");
    return receipt.control;
  }

  /** The local proof protocol checks this synchronously at every step. Use
   * the same sealed receipt as the launch gate and retain no plaintext copy. */
  currentControlAuthority() {
    try {
      if (!this.currentInstallation() || this.data.version !== 2) return null;
      const control = this.activeControl();
      requireStore(control);
      this.validate(this.data, control);
      return Object.freeze(control);
    } catch {
      return null;
    }
  }

  /** Check the exact disk generation again before releasing authority to a private caller. */
  controlAuthority() {
    return this.serial(async () => {
      try {
        await this.read();
        requireStore(this.receipt === (await this.readReceipt()));
        const control = this.activeControl();
        requireStore(control && this.data.version === 2);
        this.validate(this.data, control);
        return control;
      } catch {
        throw new Error(unavailable);
      }
    });
  }

  async sameControl(candidate: unknown) {
    try {
      return currentControl(await this.controlAuthority(), candidate);
    } catch {
      return false;
    }
  }

  private async saveReceipt(sealed: string) {
    return this.writeReceipt(JSON.stringify({ encrypted: sealed }));
  }

  private async writeReceipt(sealed: string) {
    const tmp = `${this.controlFile}.${randomUUID()}.tmp`;
    const handle = await open(tmp, "wx", 0o600);
    try {
      try {
        await handle.writeFile(sealed);
        await handle.sync();
      } finally {
        await handle.close();
      }
      requireStore((await this.readBytes(tmp)).toString() === sealed);
      requireStore((await this.readReceipt()) === this.receipt);
      if (this.receipt === null) await link(tmp, this.controlFile);
      else await rename(tmp, this.controlFile);
      this.receipt = sealed;
    } finally {
      await unlink(tmp).catch(() => {});
    }
    requireStore((await this.readReceipt()) === sealed);
  }

  private validate(data: StoredConfig, control = this.activeControl()): DesktopStorageState {
    const weak = this.protectedStore(signedMaterial(data));
    if (data.version === 2)
      requireStore(
        control &&
          data.encryptedSeal &&
          this.decrypt(data.encryptedSeal) === controlSeal(control, identitySeal(data)),
      );
    else requireStore(!data.encryptedSeal && !control);
    const binding = this.binding(data);
    const draft = this.pending(data);
    const floor = control && this.openReceipt()?.bound;
    if (floor) requireStore(binding?.recovery.approvalId === floor || draft?.recovery?.approvalId === floor);
    if (data.encryptedToken) {
      requireStore(!data.legacyRetired && !binding && data.deviceId);
      if (data.version === 2) this.legacyIdentity(data);
      else requireStore(this.decrypt(data.encryptedToken));
    } else if (!binding) requireStore(!data.deviceId && !data.organizationId);
    const reference = this.launchReference(data);
    const rejection = this.receipt && ControlFile.parse(JSON.parse(this.receipt)).rejection;
    const denied = !!(control && reference && rejection === controlSeal(control, `rejected:${reference}`));
    if ((data.revoked || denied || (this.rejected && this.rejected === reference)) && !draft?.recovery)
      return "revoked";
    if (draft?.intent === "rotation") {
      requireStore(
        binding &&
          data.encryptedKey &&
          binding.pairingId === draft.pairingId &&
          draft.generation === binding.recovery.generation + 1 &&
          draft.fingerprint !== binding.recovery.fingerprint &&
          (!draft.recovery ||
            (draft.recovery.ownerUserId === binding.recovery.ownerUserId &&
              draft.recovery.approvalId === binding.recovery.approvalId)),
      );
      // An unsubmitted candidate leaves the current key usable. An ambiguous
      // completion must be recovered before the next launch.
      return draft.recovery ? "recovery" : "signed";
    }
    if (draft) {
      requireStore(
        draft.intent === "new"
          ? !binding && !data.encryptedToken
          : draft.intent === "upgrade"
            ? data.encryptedToken
            : binding && !data.encryptedKey && draft.generation === binding.recovery.generation + 1,
      );
      return draft.recovery ? "recovery" : "pending";
    }
    if (binding) return data.encryptedKey ? "signed" : "lost";
    // A fresh profile on a weak backend stays "weak": it can never pair a signed key there.
    return data.encryptedToken ? "legacy" : weak ? "weak" : "unpaired";
  }

  storageState(): DesktopStorageState {
    if (this.stale) return "corrupt";
    try {
      return this.validate(this.data);
    } catch (error) {
      return error instanceof ProtectedFailure ? error.state : "corrupt";
    }
  }

  /** An opaque reference scopes a delayed exit to the exact credentials we launched. */
  private launchReference(data = this.data) {
    const record = data.encryptedBinding ?? data.encryptedToken;
    return record ? digest(record) : null;
  }

  /** Prepare a negative receipt while the store is open. A later lock does not require replacing any ciphertext. */
  rejectionHandler() {
    const reference = this.launchReference();
    const receipt = this.receipt;
    const control = this.activeControl();
    requireStore(reference && control && receipt);
    this.validate(this.data, control);
    const denied = JSON.stringify({
      encrypted: ControlFile.parse(JSON.parse(receipt)).encrypted,
      rejection: controlSeal(control, `rejected:${reference}`),
    });
    const current = () => reference === this.launchReference() && receipt === this.receipt;
    return () => {
      if (!current()) return Promise.resolve();
      this.rejected = reference;
      return this.serial(async () => {
        if (current()) await this.writeReceipt(denied);
      });
    };
  }

  /** A pending encrypted receipt can finish only its exact predecessor or its already-written successor. */
  private async finishTransition(receipt: ControlReceipt) {
    requireStore(receipt.phase !== "ready");
    await this.original();
    if (this.revision === receipt.before) {
      const opening = receipt.phase === "opening";
      requireStore(opening ? this.data.version === 1 : this.data.version === 2);
      const next: StoredConfig = opening
        ? { ...this.data, version: 2, legacyRetired: this.data.legacyRetired || !!this.data.encryptedBinding }
        : this.cleared();
      await this.save(next, receipt.control);
    } else {
      requireStore(this.data.version === 2);
      this.validate(this.data, receipt.control);
    }
    const complete: ControlReceipt = { ...receipt, phase: "ready", before: null };
    await this.saveReceipt(this.encrypt(JSON.stringify(complete)));
    this.validate(this.data);
    this.rejected = null;
  }

  migrate() {
    return this.serial(async () => {
      try {
        await this.original();
        requireStore(this.receipt === (await this.readReceipt()));
        this.stale = false;
        let receipt = this.openReceipt();
        if (!receipt) {
          requireStore(this.validate(this.data) !== "weak");
          requireStore(this.data.version === 1);
          // An older token can decrypt even when the target workspace or subject is missing.
          // Never create an installation receipt for that ambiguous record.
          if (this.data.encryptedToken) this.legacyIdentity(this.data);
          await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
          receipt = {
            version: 1,
            phase: "opening",
            scope: installationScope(dirname(this.file), this.account),
            before: this.revision,
            control: createControl(),
            bound: this.binding()?.recovery.approvalId ?? null,
          };
          await this.saveReceipt(this.encrypt(JSON.stringify(receipt)));
        }
        if (receipt.phase === "ready") this.validate(this.data);
        else await this.finishTransition(receipt);
        if (this.rejected && this.rejected === this.launchReference() && !this.data.revoked)
          await this.save({ ...this.data, revoked: true });
      } catch {
        throw new Error(unavailable);
      }
    });
  }

  /** Public description for local onboarding. The renderer cannot choose a device ID. */
  identity() {
    try {
      const state = this.validate(this.data);
      requireStore(state !== "revoked" && state !== "weak");
      const binding = this.binding();
      const pending = this.pending();
      if (pending?.recovery)
        return { state: "recovery" as const, intent: pending.intent, deviceId: pending.recovery.deviceId };
      if (binding)
        return {
          state: this.data.encryptedKey ? ("signed" as const) : ("lost" as const),
          deviceId: binding.recovery.deviceId,
        };
      if (this.data.encryptedToken) return { state: "legacy" as const, deviceId: this.data.deviceId };
      requireStore(!this.data.deviceId && !this.data.organizationId);
      return { state: "unpaired" as const };
    } catch {
      return { state: "locked" as const };
    }
  }

  private serial<T>(run: () => Promise<T>) {
    const task = this.writes.then(run);
    this.writes = task.then(
      () => {},
      () => {},
    );
    return task;
  }

  update(
    patch: Partial<
      Pick<
        StoredConfig,
        | "webUrl"
        | "apiUrl"
        | "deviceName"
        | "onboarded"
        | "quickChatShortcut"
        | "lastAppImageName"
        | "lastAppVersion"
        | "updateChannel"
        | "loginItem"
      >
    >,
  ) {
    return this.serial(async () => {
      const next = { ...this.data };
      for (const key of ["apiUrl", "webUrl"] as const) {
        const value = patch[key];
        if (value === undefined) continue;
        requireStore(!((this.paired || next.encryptedPending) && next[key] && value !== next[key]));
        next[key] = value;
      }
      if (patch.deviceName !== undefined) next.deviceName = patch.deviceName;
      if (patch.onboarded !== undefined) next.onboarded = patch.onboarded;
      if (QuickShortcutId.safeParse(patch.quickChatShortcut).success)
        next.quickChatShortcut = patch.quickChatShortcut;
      if (FileName.safeParse(patch.lastAppImageName).success) next.lastAppImageName = patch.lastAppImageName;
      if (AppVersion.safeParse(patch.lastAppVersion).success) next.lastAppVersion = patch.lastAppVersion;
      if (UpdateChannel.safeParse(patch.updateChannel).success) next.updateChannel = patch.updateChannel;
      const loginItem = LoginItemRecord.safeParse(patch.loginItem);
      if (loginItem.success) next.loginItem = loginItem.data;
      await this.save(next);
    });
  }

  /** Import a legacy record only while this store is unpaired. Signed pairing never calls this. */
  setDevice(input: { deviceId: string; organizationId: string | null; deviceName: string; token: string }) {
    return this.serial(async () => {
      requireStore(this.storageState() === "unpaired" && !this.data.legacyRetired);
      const { token, ...fields } = input;
      await this.save({ ...this.data, ...fields, encryptedToken: this.encrypt(token) });
    });
  }

  token() {
    if (!this.data.encryptedToken || this.data.encryptedBinding || this.storageState() !== "legacy")
      return null;
    try {
      return this.decrypt(this.data.encryptedToken);
    } catch {
      return null;
    }
  }

  private legacyIdentity(data: StoredConfig) {
    const { apiUrl, deviceId, organizationId, encryptedToken } = data;
    requireStore(apiUrl && encryptedToken);
    const token = this.decrypt(encryptedToken);
    return DesktopIdentity.parse({
      kind: "legacy",
      apiUrl,
      deviceId,
      organizationId,
      token,
      pairingId: legacyPairingId(token, apiUrl),
    });
  }

  /** Private main process only. Revalidate every launch, including a supervisor restart. */
  launchIdentity(): DesktopIdentity | null {
    try {
      if (this.revision && !this.currentInstallation()) return null;
      const available = this.storageState();
      if (available !== "signed" && available !== "legacy") return null;
      const { encryptedKey } = this.data;
      if (available === "signed" && encryptedKey)
        return DesktopIdentity.parse({
          kind: "signed",
          ...this.binding(),
          privateKey: this.decrypt(encryptedKey),
        });
      if (available === "legacy") return this.legacyIdentity(this.data);
    } catch {
      /* Locked, missing or inconsistent records cannot authorize a launch. */
    }
    return null;
  }

  preparePairing(input: DesktopPairing) {
    return this.prepareKey(input);
  }

  /** Only trusted main-process code can request rotation. No renderer
   * parameter selects a device, origin or key. */
  prepareRotation() {
    return this.prepareKey(null);
  }

  openRotationKey(fingerprint: string) {
    return this.serial(async () => {
      const data = await this.read();
      const state = this.validate(data);
      const draft = this.pending(data),
        binding = this.binding(data);
      requireStore(
        (state === "signed" || state === "recovery") &&
          draft?.intent === "rotation" &&
          draft.fingerprint === fingerprint &&
          binding &&
          data.encryptedKey,
      );
      return desktopSigner(binding.apiUrl, this.decrypt(data.encryptedKey), binding.recovery.fingerprint);
    });
  }

  private prepareKey(input: DesktopPairing | null) {
    return this.serial(async () => {
      this.protectedStore();
      const data =
        input === null
          ? Draft.parse({
              apiUrl: this.data.apiUrl,
              webUrl: this.data.webUrl,
              deviceName: this.data.deviceName,
              intent: "rotation",
            })
          : Pairing.parse(input);
      const { apiUrl, webUrl, intent } = data;
      const { deviceId, organizationId } = this.data;
      const prior = this.binding();
      const existing = this.pending();
      requireStore(!this.data.apiUrl || this.data.apiUrl === apiUrl);
      requireStore(!this.data.webUrl || this.data.webUrl === webUrl);
      const active = prior?.recovery;
      const state = this.identity().state;
      if (existing) {
        requireStore(
          existing.intent === intent &&
            existing.apiUrl === apiUrl &&
            existing.webUrl === webUrl &&
            (existing.recovery
              ? state === "recovery"
              : intent === "rotation"
                ? state === "signed"
                : this.storageState() === "pending"),
        );
      } else {
        const legacy = this.launchIdentity();
        requireStore(
          intent === "new"
            ? state === "unpaired"
            : intent === "upgrade"
              ? state === "legacy" && legacy?.kind === "legacy"
              : intent === "rotation"
                ? state === "signed" && active
                : state === "lost" && active,
        );
        const generation = (active?.generation ?? 0) + 1;
        const pairingId = prior?.pairingId ?? legacy?.pairingId ?? randomBytes(32).toString("hex");
        const signer = await createDeviceSigner(
          {
            save: async (key) => {
              const privateKey = encodeDesktopKey(key);
              const entry = Pending.parse({
                ...data,
                pairingId,
                privateKey,
                generation,
                fingerprint: desktopFingerprint(privateKey),
              });
              await this.save({
                ...this.data,
                apiUrl,
                webUrl,
                deviceName: data.deviceName,
                encryptedPending: this.encrypt(JSON.stringify(entry)),
              });
            },
            load: async () => desktopKey(this.pending(await this.read())!.privateKey),
          },
          { origin: apiUrl, clientId: DESKTOP_CLIENT_ID },
        );
        requireStore(
          signer.fingerprint === this.pending()?.fingerprint && signer.fingerprint !== active?.fingerprint,
        );
      }
      const draft = this.pending(await this.read());
      requireStore(draft);
      const signer = await desktopSigner(apiUrl, draft.privateKey, draft.fingerprint);
      return {
        signer,
        active,
        recovery: draft.recovery,
        generation: draft.generation,
        deviceId,
        organizationId,
      };
    });
  }

  remember(fingerprint: string, expected: DeviceGrantRecoveryRequest) {
    return this.serial(async () => {
      const pending = this.pending(),
        recovery = DesktopRecovery.parse(expected);
      requireStore(
        pending &&
          (!pending.recovery ||
            (pending.intent === "rotation" && pending.recovery.approvalId === recovery.approvalId)) &&
          pending.fingerprint === fingerprint &&
          fingerprint === recovery.fingerprint &&
          pending.generation === recovery.generation,
      );
      const { deviceId, organizationId } = this.data;
      requireStore(
        (!deviceId || deviceId === recovery.deviceId) &&
          (!organizationId || organizationId === recovery.organizationId),
      );
      const active = this.binding()?.recovery;
      if (pending.intent === "rotation") requireStore(active?.approvalId === recovery.approvalId);
      if (active)
        requireStore(
          active.ownerUserId === recovery.ownerUserId && active.generation + 1 === recovery.generation,
        );
      await this.save({
        ...this.data,
        encryptedPending: this.encrypt(JSON.stringify({ ...pending, recovery })),
      });
      const fresh = this.pending(await this.read());
      requireStore(fresh?.recovery?.approvalId === recovery.approvalId && fresh.fingerprint === fingerprint);
      return {
        recovery: fresh.recovery,
        signer: await desktopSigner(fresh.apiUrl, fresh.privateKey, fingerprint),
      };
    });
  }

  promote(fingerprint: string, confirmed: DeviceGrantBinding) {
    return this.serial(async () => {
      const entry = this.pending(await this.read());
      requireStore(entry && entry.fingerprint === fingerprint && entry.recovery);
      const { recovery, apiUrl, webUrl, deviceName, pairingId } = entry;
      requireStore(
        confirmed.deviceId === recovery.deviceId &&
          confirmed.organizationId === recovery.organizationId &&
          confirmed.generation === recovery.generation &&
          confirmed.recoveryId === recovery.approvalId,
      );
      const binding = DesktopBinding.parse({ recovery, apiUrl, webUrl, pairingId });
      const next = {
        ...this.data,
        apiUrl,
        webUrl,
        deviceName,
        deviceId: recovery.deviceId,
        organizationId: recovery.organizationId,
        encryptedBinding: this.encrypt(JSON.stringify(binding)),
        encryptedKey: this.encrypt(entry.privateKey),
        legacyRetired: true,
        revoked: false,
        encryptedToken: null,
        encryptedPending: null,
      };
      requireStore(this.binding(next));
      const receipt = this.openReceipt();
      if (receipt) {
        requireStore(receipt.phase === "ready");
        this.validate(this.data);
        await this.saveReceipt(this.encrypt(JSON.stringify({ ...receipt, bound: recovery.approvalId })));
      }
      await this.save(next);
    });
  }

  /** The server confirmed this approval expired unused. Keep the same encrypted candidate for a new review. */
  releaseExpired(input: DeviceGrantRecoveryRequest) {
    return this.serial(async () => {
      const pending = this.pending(await this.read());
      requireStore(
        pending?.recovery &&
          pending.intent !== "rotation" &&
          isDeepStrictEqual(pending.recovery, DesktopRecovery.parse(input)),
      );
      await this.save({
        ...this.data,
        encryptedPending: this.encrypt(JSON.stringify({ ...pending, recovery: undefined })),
      });
    });
  }

  discardPending(fingerprint: string) {
    return this.serial(async () => {
      const pending = this.pending();
      if (pending?.fingerprint === fingerprint && !pending.recovery)
        await this.save({ ...this.data, encryptedPending: null });
    });
  }

  private cleared(): StoredConfig {
    return {
      ...this.data,
      legacyRetired: this.data.legacyRetired || this.data.revoked || !!this.data.encryptedBinding,
      revoked: false,
      deviceId: null,
      organizationId: null,
      encryptedToken: null,
      encryptedPending: null,
      encryptedKey: null,
      encryptedBinding: null,
      onboarded: false,
    };
  }

  unpair(retire?: () => Promise<boolean>) {
    return this.serial(async () => {
      this.validate(this.data);
      await this.original();
      requireStore((await this.readReceipt()) === this.receipt);
      if (this.data.version === 1) {
        await this.save(this.cleared());
        return;
      }
      const prior = this.openReceipt();
      requireStore(retire && prior?.phase === "ready");
      const next: ControlReceipt = {
        ...prior,
        control: createControl(prior.control),
        before: this.revision,
        phase: "retiring",
        bound: null,
      };
      // Seal while the current generation is still readable. A lock after verified retirement
      // leaves a resumable successor, never a partially cleared profile.
      const sealed = this.encrypt(JSON.stringify(next));
      requireStore((await retire()) === true);
      await this.saveReceipt(sealed);
      await this.finishTransition(next);
    });
  }

  private async original() {
    try {
      const bytes = await this.readBytes();
      requireStore(this.revision === digest(bytes));
      return bytes;
    } catch (error) {
      if (!this.revision && (error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new Error(unavailable);
    }
  }

  /** Publish a verified replacement, restoring the prior bytes if the account locks during promotion. */
  private async save(next: StoredConfig, transition?: DesktopControl) {
    const control = transition ?? this.activeControl();
    const verify = (data: StoredConfig) => {
      requireStore(!this.damaged);
      // Server discovery and offline preferences precede any key use on a fresh installation.
      if (
        data.version === 1 &&
        !control &&
        !data.encryptedSeal &&
        !data.encryptedBinding &&
        !data.encryptedPending &&
        !data.encryptedKey &&
        !data.encryptedToken &&
        !data.deviceId &&
        !data.organizationId &&
        !data.legacyRetired &&
        !data.revoked
      )
        return;
      this.validate(data, control);
    };
    if (!transition) verify(this.data);
    const parsed = StoredConfig.parse(next);
    if (parsed.version === 2) {
      requireStore(control);
      parsed.encryptedSeal = this.encrypt(controlSeal(control, identitySeal(parsed)));
    }
    verify(parsed);
    const bytes = Buffer.from(`${JSON.stringify(parsed, null, 2)}\n`);
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    const original = await this.original();
    const stage = async (content: Buffer, replacing: boolean) => {
      const tmp = `${this.file}.${randomUUID()}.tmp`;
      const handle = await open(tmp, "wx", 0o600);
      try {
        try {
          await handle.writeFile(content);
          await handle.sync();
        } finally {
          await handle.close();
        }
        const reread = await this.readBytes(tmp);
        requireStore(reread.equals(content));
        if (replacing) {
          verify(StoredConfig.parse(JSON.parse(reread.toString())));
          await this.original();
          requireStore((await this.readReceipt()) === this.receipt);
        }
        await rename(tmp, this.file);
      } finally {
        await unlink(tmp).catch(() => {});
      }
    };
    await stage(bytes, true);
    try {
      const saved = await this.readBytes();
      requireStore(saved.equals(bytes));
      verify(StoredConfig.parse(JSON.parse(saved.toString())));
      this.revision = digest(saved);
      this.data = parsed;
    } catch {
      try {
        requireStore((await this.readBytes()).equals(bytes));
        if (original) await stage(original, false);
        else await unlink(this.file);
      } catch {
        this.damaged = true;
      }
      throw new Error(unavailable);
    }
  }
}
