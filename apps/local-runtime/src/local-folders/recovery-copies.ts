import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  canonicalFileName,
  canonicalJson,
  decodeFolderText,
  FolderSyncList,
  FOLDER_LIMITS as L,
} from "@ocw/contracts";
import {
  FolderCopied,
  FolderCopyConfirmation,
  FolderDesktopIdentity,
  FolderRecoveryItem,
  FolderRecoveryList,
  FolderRecoveryQuery,
  FolderRecoveryRequest,
} from "@ocw/contracts/folder-native";
import { sanitizeString } from "../sanitize.js";
import type { FolderConnection } from "./commands.js";
import { localFile, localProof, matchesData } from "./compare-local.js";
import { journalScope, loadJournal } from "./journal.js";
import { assertWriterClear } from "./locks.js";
import { FolderFault, type FolderVolume, sha256 } from "./native.js";
import { saveRecoveryCopy } from "./recovery.js";
import type { FolderRoots, RootRecord } from "./roots.js";
import { ordered } from "./state.js";
import type { FolderLock } from "./writer.js";

type Ticket = { ticket: string; digest: string };
type Access = Pick<FolderRecoveryQuery, "folderId" | "revision" | "originDeviceId">;
function requireOwner(value: unknown): asserts value {
  if (!value) throw new FolderFault("denied");
}

/** Independent of the server result lifetime. Recovery inodes stay private,
 * including when an editor continues writing to a displaced file. */
export class FolderRecovery {
  private readonly vault: string;
  private pending?: FolderCopyConfirmation;
  constructor(
    private roots: FolderRoots,
    private link: FolderConnection,
    private trusted: () => boolean = () => true,
  ) {
    this.vault = join(roots.directory, "vault");
  }
  private async allowed(access: Access, local: RootRecord, write: boolean) {
    const { ownerId, organizationId, deviceId } = this.roots.pairing;
    requireOwner(
      access.originDeviceId === deviceId &&
        access.folderId === local.folderId &&
        local.revision === access.revision &&
        !local.revoked &&
        !local.pendingSync &&
        this.link.current() &&
        this.trusted(),
    );
    const active = FolderDesktopIdentity.parse(await this.link.request("identity"));
    requireOwner(
      active.organizationId === organizationId && active.ownerId === ownerId && active.deviceId === deviceId,
    );
    const state = FolderSyncList.parse(await this.link.request("")).folders.find(
      (row) => row.folderId === local.folderId,
    );
    requireOwner(
      state &&
        !state.revokedAt &&
        state.revision === access.revision &&
        state.nonce === local.nonce &&
        state.alias === local.alias &&
        this.link.current() &&
        this.trusted(),
    );
    if (write) await assertWriterClear(this.vault, local.identity);
  }
  private async locked<T>(
    access: Access,
    write: boolean,
    work: (r: RootRecord, v: FolderVolume, lock: FolderLock) => Promise<T>,
  ) {
    return ordered(join(this.roots.directory, access.folderId), async () => {
      const { record, volume } = await this.roots.pinFolderRoot(access.folderId);
      await this.allowed(access, record, write);
      const lock = await volume.lock();
      try {
        lock.assertHeld();
        const result = await work(record, volume, lock);
        lock.assertHeld();
        await volume.check();
        if (!write) await this.allowed(access, record, false);
        return result;
      } finally {
        await lock.release();
      }
    });
  }
  private async read(volume: FolderVolume, access: Access, id: string) {
    const journal = await loadJournal(this.vault, id);
    if (
      !journal ||
      journal.id !== id ||
      journal.scope !== journalScope(this.roots.pairing, access.folderId) ||
      journal.rootIdentity !== volume.identity ||
      journal.vaultIdentity !== volume.vaultIdentity ||
      journal.before.kind !== "existing" ||
      !journal.oldIdentity
    )
      return null;
    const retained = await volume.recovery(id).catch((error: unknown) => {
      if (error instanceof FolderFault && error.code === "missing") return null;
      throw error;
    });
    if (!retained || retained.identity !== journal.oldIdentity) return null;
    const text = decodeFolderText(retained.bytes);
    if (
      text === null ||
      sanitizeString(text, []) !== text ||
      sanitizeString(journal.path, []) !== journal.path
    )
      return null;
    const digest = sha256(retained.bytes);
    return FolderRecoveryItem.parse({
      id,
      path: journal.path,
      bytes: retained.bytes.length,
      createdAt: journal.createdAt,
      sha256: digest,
      lateSave: digest !== journal.before.sha256 || retained.mode !== journal.oldMode,
    });
  }
  async list(input: FolderRecoveryQuery): Promise<FolderRecoveryList> {
    const query = FolderRecoveryQuery.parse(input);
    return this.locked(query, false, async (_record, volume) => {
      const names = await readdir(this.vault);
      if (names.length > 8192) throw new FolderFault("limit");
      const items: FolderRecoveryItem[] = [];
      let next: string | null = null;
      for (const name of names.sort()) {
        const id = /^edit-([0-9a-f-]{36})\.json$/.exec(name)?.[1];
        if (!id || (query.cursor && id <= query.cursor)) continue;
        const item = await this.read(volume, query, id);
        if (!item) continue;
        if (items.length === L.list) {
          next = items.at(-1)!.id;
          break;
        }
        items.push(item);
      }
      return FolderRecoveryList.parse({ kind: "recovery", items, query, next });
    });
  }
  private async proposal(record: RootRecord, volume: FolderVolume, request: FolderRecoveryRequest) {
    const source = await this.read(volume, request, request.id);
    requireOwner(
      source &&
        source.sha256 === request.sha256 &&
        canonicalFileName(source.path) !== canonicalFileName(request.path) &&
        sanitizeString(request.path, []) === request.path,
    );
    const target = await localFile(volume, request.path);
    if (target.file) throw new FolderFault("conflict");
    const digest = sha256(
      canonicalJson({
        request,
        source,
        target: localProof(target),
        identity: volume.identity,
        nonce: record.nonce,
      }),
    );
    return { source, digest, target };
  }
  async prepare(input: FolderRecoveryRequest) {
    this.pending = undefined;
    const request = FolderRecoveryRequest.parse(input);
    return this.locked(request, true, async (record, volume) => {
      const { source, digest } = await this.proposal(record, volume, request);
      const confirmation = FolderCopyConfirmation.parse({
        kind: "confirm-copy",
        ticket: randomUUID(),
        digest,
        source,
        request,
        validUntil: Date.now() + L.confirmationMs,
        alias: record.alias,
      });
      this.pending = confirmation;
      return confirmation;
    });
  }
  cancel(answer: Ticket) {
    if (this.pending?.ticket === answer.ticket && this.pending.digest === answer.digest)
      this.pending = undefined;
  }
  async confirm(answer: Ticket): Promise<FolderCopied> {
    const pending = this.pending;
    this.pending = undefined;
    requireOwner(pending && pending.ticket === answer.ticket && pending.digest === answer.digest);
    const { request } = pending;
    const check = () => this.trusted() && this.link.current() && Date.now() < pending.validUntil;
    return this.locked(request, true, async (record, volume, lock) => {
      const { source, digest, target } = await this.proposal(record, volume, request);
      requireOwner(check() && matchesData(source, pending.source) && digest === pending.digest);
      const result = await saveRecoveryCopy(
        volume,
        this.vault,
        request.id,
        request.path,
        request.sha256,
        async () => {
          await this.allowed(request, record, true);
          return check();
        },
        { lock, scope: journalScope(this.roots.pairing, request.folderId), parent: target.parent, check },
      );
      if (result !== "applied") throw new FolderFault("conflict");
      return FolderCopied.parse({ kind: "copied", id: request.id, path: request.path });
    });
  }
}
