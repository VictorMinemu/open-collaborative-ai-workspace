import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  canonicalJson,
  FOLDER_LIMITS,
  FolderCallClaim,
  type FolderCallResult,
  FolderCommand,
  FolderCommitPermit,
  type FolderGrant,
  FolderGrants,
  FolderOperationReply,
  type FolderOperationResult,
  FolderPath,
  FolderPermit,
  FolderSha256,
  FolderSyncList,
  FolderSyncState,
  FolderWriteReview,
  intersectFolderGrants,
  narrowerFolderGrants,
  Ok,
} from "@ocw/contracts";
import { z } from "zod";
import { sanitizeValue } from "../sanitize.js";
import { flushFolderApplications } from "./apply-outbox.js";
import { readFolderFile } from "./boundary.js";
import { FolderCalls } from "./calls.js";
import { journalScope, loadJournal } from "./journal.js";
import { assertWriterClear } from "./locks.js";
import { FolderFault, type FolderVolume, sha256 } from "./native.js";
import { reconcileFolderChange, recoverRoot } from "./recovery.js";
import type { FolderRoots, RootRecord } from "./roots.js";
import { loadState, ordered, saveState } from "./state.js";
import { commitFolderChange, type FolderLock } from "./writer.js";

export interface FolderConnection {
  readonly linkId: string;
  current: () => boolean;
  request: (route: string, body?: unknown) => Promise<unknown>;
}
export interface FolderHandlers {
  read?: (volume: FolderVolume, claim: FolderCallClaim, current: () => boolean) => Promise<FolderCallResult>;
  directed?: (command: Extract<FolderCommand, { generation: unknown }>) => Promise<boolean>;
}
const Proof = z.strictObject({
  binding: FolderSha256,
  identity: z.string().nullable(),
  parent: z.string(),
  mode: z.int().nullable(),
});
const Pending = z.strictObject({
  folderId: z.uuid(),
  operationId: z.uuid(),
  permit: FolderPermit,
  path: FolderPath,
  sha256: FolderSha256,
  result: FolderOperationReply.shape.result.optional(),
});
type Pending = z.infer<typeof Pending>;
const Outbox = z.array(Pending).max(128);
const compare = (a: FolderGrant, b: FolderGrant) => a.agentId.localeCompare(b.agentId);
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
function eligible(root: RootRecord, c: FolderCallClaim) {
  return (
    root.folderId === c.folderId &&
    root.revision === c.revision &&
    !root.pendingSync &&
    !root.revoked &&
    root.pairing.organizationId === c.organizationId &&
    root.pairing.deviceId === c.deviceId &&
    root.pairing.ownerId === c.ownerId &&
    c.ownerId === c.requesterId &&
    root.grants.some(
      (g) => g.agentId === c.agentId && g.requesterId === c.ownerId && g.rights.includes(c.call.op),
    )
  );
}
const refusal = (error: unknown) => ({
  kind: "refused" as const,
  code: error instanceof FolderFault ? error.code : ("io" as const),
});

export class FolderCommands {
  private readonly calls = new FolderCalls();
  private readonly seen = new Set<string>();
  private readonly vault: string;
  private readonly queue: string;
  constructor(
    readonly roots: FolderRoots,
    private readonly cloud: FolderConnection,
    private readonly handlers: FolderHandlers = {},
  ) {
    this.vault = join(roots.directory, "vault");
    this.queue = "receipts-" + sha256(canonicalJson(roots.pairing)) + ".json";
  }
  private async call<T>(schema: z.ZodType<T>, route: string, body?: unknown): Promise<T> {
    if (!this.cloud.current()) throw new FolderFault("offline");
    const reply = await this.cloud.request(route, body);
    if (!this.cloud.current()) throw new FolderFault("offline");
    const result = schema.safeParse(reply);
    if (!result.success) throw new FolderFault("invalid");
    return result.data;
  }
  private locked<T>(
    folderId: string,
    work: (r: RootRecord, v: FolderVolume, lock: FolderLock) => Promise<T>,
  ) {
    return ordered(this.roots.directory + "/" + folderId, async () => {
      const { record, volume } = await this.roots.pinFolderRoot(folderId);
      const lock = await volume.lock();
      try {
        lock.assertHeld();
        return await work(record, volume, lock);
      } finally {
        await lock.release();
      }
    });
  }
  private save(root: RootRecord, patch: Partial<RootRecord>) {
    return this.roots.update(root.folderId, async (prev) => {
      if (!same(root, prev)) throw new FolderFault("stale");
      return { ...prev, ...patch };
    });
  }
  private async sendConsent(
    local: RootRecord,
    grants: FolderGrant[],
    lock: FolderLock,
    remote?: FolderSyncState,
    check = () => true,
  ) {
    const base = remote ?? local;
    const equal = remote && !local.revoked && same(remote.grants, grants);
    const next = {
      folderId: local.folderId,
      alias: local.alias,
      revision: equal ? base.revision : base.revision + 1,
      nonce: equal ? base.nonce : randomUUID(),
      grants,
      ...(local.revoked ? { revoke: true } : {}),
      ...(!equal && base.revision ? { previousNonce: base.nonce } : {}),
    };
    lock.assertHeld();
    const ack = await this.call(FolderSyncState, "consent", next);
    lock.assertHeld();
    if (
      !check() ||
      ack.folderId !== local.folderId ||
      ack.alias !== local.alias ||
      !same(ack.grants, grants) ||
      ack.revision !== next.revision ||
      ack.nonce !== next.nonce ||
      !!ack.revokedAt !== local.revoked
    )
      throw new FolderFault("stale");
    return this.save(local, { revision: ack.revision, nonce: ack.nonce, grants, pendingSync: false });
  }
  /** A pending change only stores removals. Losing an increase response never
   * activates that increase on a future connection. */
  async change(
    folderId: string,
    revision: number,
    requested: FolderGrant[],
    revoke = false,
    expectedState?: string,
    check = () => true,
  ) {
    const grants = FolderGrants.parse(requested).sort(compare);
    return this.locked(folderId, async (root, volume, lock) => {
      if (
        root.revoked ||
        root.revision !== revision ||
        (expectedState && sha256(canonicalJson(root)) !== expectedState) ||
        (revoke && grants.length) ||
        grants.some((g) => g.requesterId !== root.pairing.ownerId) ||
        !check()
      )
        throw new FolderFault("stale");
      const increase = !revision || !narrowerFolderGrants(root.grants, grants);
      if (increase) await assertWriterClear(this.vault, volume.identity);
      if (increase && (!this.cloud.current() || (root.pendingSync && revision > 0)))
        throw new FolderFault("offline");
      const local = await this.save(root, {
        grants: intersectFolderGrants(root.grants, grants),
        pendingSync: true,
        revoked: revoke,
      });
      if (!this.cloud.current() && !increase) return local;
      try {
        await volume.check();
        lock.assertHeld();
        if (!check()) throw new FolderFault("stale");
        return await this.sendConsent(local, grants, lock, undefined, check);
      } catch (e) {
        if (increase) throw e;
        return local;
      }
    });
  }
  async synchronize() {
    const { folders } = await this.call(FolderSyncList, "");
    for (const item of await this.roots.list()) {
      const remote = folders.find((f) => f.folderId === item.folderId);
      if (!remote && !item.revision) continue;
      await this.locked(item.folderId, async (local, _volume, lock) => {
        if (!remote) return this.save(local, { grants: [], revoked: true, pendingSync: true });
        if (
          remote.alias !== local.alias ||
          remote.revision < local.revision ||
          (remote.revision === local.revision && remote.nonce !== local.nonce)
        )
          return;
        if (remote.revokedAt)
          return this.save(local, {
            grants: [],
            revoked: true,
            revision: remote.revision,
            nonce: remote.nonce,
            pendingSync: false,
          });
        const grants = intersectFolderGrants(local.grants, remote.grants).sort(compare);
        const strict = await this.save(local, { grants, pendingSync: true });
        return this.sendConsent(strict, grants, lock, remote);
      }).catch(() => {
        /* A failed root stays unavailable until revalidation. */
      });
    }
    await this.flushReceipts();
    // A failed result remains in the per-pairing journal. Recheck it before
    // the next local comparison, without blocking unrelated registrations.
    await flushFolderApplications(this.roots, this.cloud).catch(() => {});
  }
  async recover() {
    for (const item of await this.roots.list()) {
      const { volume } = await this.roots.pinFolderRoot(item.folderId);
      await recoverRoot(volume, this.vault);
    }
  }
  private loadQueue() {
    return loadState(this.roots.directory, this.queue, Outbox).then((v) => v ?? []);
  }
  private async receipt(item: Pending, remove = false) {
    await ordered(this.queue, async () => {
      const pending = (await this.loadQueue()).filter((x) => x.operationId !== item.operationId);
      if (!remove) pending.push(item);
      await saveState(this.roots.directory, this.queue, Outbox.parse(pending));
    });
  }
  private async flushReceipts() {
    for (const item of await this.loadQueue()) {
      try {
        let result = item.result;
        if (!result) {
          const { volume } = await this.roots.pinFolderRoot(item.folderId);
          const journal = await loadJournal(this.vault, item.operationId);
          if (!journal || journal.path !== item.path || journal.after !== item.sha256) continue;
          const outcome = await reconcileFolderChange(volume, this.vault, item.operationId);
          result =
            outcome === "applied"
              ? { kind: "write", path: item.path, sha256: item.sha256 }
              : { kind: "refused", code: "conflict" };
          await this.receipt({ ...item, result });
        }
        await this.reply(item.operationId, item.permit, result);
        await this.receipt(item, true);
      } catch {
        /* Reconcile the terminal receipt on a later authenticated link. */
      }
    }
  }
  private reply(id: string, permit: FolderPermit, result: FolderOperationResult) {
    const body = FolderOperationReply.parse({ linkId: this.cloud.linkId, permit, result });
    return this.call(Ok, "operations/" + id + "/result", body);
  }
  private proof(c: FolderCallClaim) {
    if (!c.review) throw new FolderFault("denied");
    const binding = sha256(
      canonicalJson({
        pairing: this.roots.pairing,
        agentId: c.agentId,
        folderId: c.folderId,
        revision: c.revision,
        call: c.call,
        review: c.review,
      }),
    );
    return { binding, name: "review-" + c.review.approvalId + ".json" };
  }
  private async review(v: FolderVolume, c: FolderCallClaim, check: () => boolean) {
    if (c.call.op !== "write" || !c.review) throw new FolderFault("denied");
    const { path, before } = c.call;
    const { binding, name } = this.proof(c);
    const current = before.kind === "existing" ? await readFolderFile(v, path, FOLDER_LIMITS.read) : null;
    if (before.kind === "existing" && current?.sha256 !== before.sha256) throw new FolderFault("conflict");
    const parent = current?.parent ?? (await v.absent(path)).parent;
    if (!check()) throw new FolderFault("stale");
    const result = FolderWriteReview.parse({
      ...c.review,
      folderId: c.folderId,
      revision: c.revision,
      path,
      before: current ? { kind: "existing", sha256: current.sha256, text: current.text } : { kind: "absent" },
    });
    await saveState(this.roots.directory, name, {
      binding,
      identity: current?.identity ?? null,
      mode: current?.mode ?? null,
      parent,
    });
    return result;
  }
  private async write(
    v: FolderVolume,
    lock: FolderLock,
    c: FolderCallClaim,
    permit: FolderPermit,
    check: () => boolean,
  ) {
    if (c.call.op !== "write") throw new FolderFault("denied");
    const { path, before, text } = c.call;
    const { binding, name } = this.proof(c);
    const verified = await loadState(this.roots.directory, name, Proof);
    if (!verified || binding !== verified.binding) throw new FolderFault("denied");
    if (before.kind === "existing") {
      const current = await readFolderFile(v, path, FOLDER_LIMITS.read);
      if (
        current.identity !== verified.identity ||
        current.mode !== verified.mode ||
        current.sha256 !== before.sha256 ||
        current.parent !== verified.parent
      )
        throw new FolderFault("conflict");
    } else if ((await v.absent(path)).parent !== verified.parent) throw new FolderFault("conflict");
    let until = Date.parse(c.expiresAt);
    const outcome = await commitFolderChange(
      v,
      this.vault,
      {
        id: c.operationId,
        scope: journalScope(this.roots.pairing, c.folderId),
        ...(verified.mode === null ? {} : { beforeMode: verified.mode }),
        path,
        before,
        text,
        parent: verified.parent,
        ...(verified.identity ? { identity: verified.identity } : {}),
      },
      async () => {
        if (!check()) return false;
        await this.receipt({
          folderId: c.folderId,
          operationId: c.operationId,
          permit,
          path,
          sha256: sha256(text),
        });
        const response = await this.call(FolderCommitPermit, "operations/" + c.operationId + "/permit", {
          linkId: this.cloud.linkId,
          permit,
        });
        until = Math.min(until, Date.parse(response.validUntil));
        return (
          response.actionHash === permit.actionHash &&
          response.revision === permit.revision &&
          response.nonce === permit.nonce &&
          check() &&
          until > Date.now()
        );
      },
      { lock, check: () => check() && until > Date.now() },
    );
    if (outcome !== "applied") throw new FolderFault("conflict");
    return { kind: "write" as const, path, sha256: sha256(text) };
  }
  async handle(input: FolderCommand): Promise<boolean> {
    const parsed = FolderCommand.safeParse(input);
    if (!parsed.success || !this.cloud.current()) return false;
    const cmd = parsed.data;
    if ("generation" in cmd)
      return ordered(this.queue + cmd.operationId, async () => {
        if (!this.cloud.current()) return false;
        return this.handlers.directed?.(cmd) ?? false;
      });
    if (cmd.action === "consent") {
      await this.synchronize();
      return true;
    }
    return ordered(this.queue + cmd.operationId, async () => {
      if (this.seen.has(cmd.operationId)) return true;
      try {
        const c = await this.call(FolderCallClaim, "operations/" + cmd.operationId + "/claim", {
          linkId: this.cloud.linkId,
        });
        const { actionHash, ...base } = c;
        if (
          c.operationId !== cmd.operationId ||
          c.folderId !== cmd.folderId ||
          c.revision !== cmd.revision ||
          (c.call.op === "write") !== (cmd.action !== "read") ||
          actionHash !== sha256(canonicalJson(base))
        )
          return false;
        const permit = { nonce: c.nonce, actionHash, revision: c.revision };
        const check = () => this.cloud.current() && Date.now() < Date.parse(c.expiresAt);
        const result = await this.locked(c.folderId, async (root, v, lock) => {
          if (!check() || !eligible(root, c)) throw new FolderFault("stale");
          if (cmd.action !== "read") await assertWriterClear(this.vault, v.identity);
          if (cmd.action === "review") return this.review(v, c, check);
          if (cmd.action === "write") return this.write(v, lock, c, permit, check);
          const answer = await (this.handlers.read ?? this.calls.runLocalFolderCall)(v, c, check);
          if (!same(sanitizeValue(answer, []), answer)) throw new FolderFault("denied");
          lock.assertHeld();
          if (!check()) throw new FolderFault("stale");
          return answer;
        }).catch(async (error) => {
          // An I/O failure may follow publication. Do not send a negative
          // receipt or lose a recovery copy until the journal settles it.
          if (cmd.action === "write" && c.call.op === "write") {
            const j = await loadJournal(this.vault, c.operationId);
            if (j && j.path === c.call.path && j.after === sha256(c.call.text)) {
              const { volume } = await this.roots.pinFolderRoot(c.folderId);
              const outcome = await reconcileFolderChange(volume, this.vault, c.operationId);
              if (outcome === "applied") return { kind: "write" as const, path: j.path, sha256: j.after };
            }
          }
          return refusal(error);
        });
        if (cmd.action === "write" && c.call.op === "write") {
          const item = {
            folderId: c.folderId,
            operationId: c.operationId,
            path: c.call.path,
            sha256: sha256(c.call.text),
            permit,
            result,
          };
          await this.receipt(item);
          await this.reply(c.operationId, permit, result);
          await this.receipt(item, true);
        } else if (check()) await this.reply(c.operationId, permit, result);
        else return false;
        if (this.seen.size >= 512) this.seen.clear();
        this.seen.add(c.operationId);
        return true;
      } catch {
        return false;
      }
    });
  }
}
