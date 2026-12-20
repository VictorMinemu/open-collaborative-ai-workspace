import { randomUUID } from "node:crypto";
import {
  canonicalJson,
  FOLDER_LIMITS,
  type FolderGrant,
  FolderGrants,
  narrowerFolderGrants,
} from "@ocw/contracts";
import { folderDigest } from "@ocw/contracts/folder-channel";
import {
  type FolderAuthorityReply,
  FolderAuthorityRequest,
  type FolderConsentPreview,
  FolderDesktopIdentity,
} from "@ocw/contracts/folder-native";
import { FolderApply } from "./apply.js";
import { FolderFault } from "./native.js";
import { FolderRecovery } from "./recovery-copies.js";
import { FolderReview } from "./review.js";
import type { FolderContext } from "./runtime.js";
import { FolderExports } from "./source.js";

type Prepare = Extract<FolderAuthorityRequest, { step: "prepare" }>;
interface Ticket {
  request: Prepare;
  summary: FolderConsentPreview;
  rootIdentity: string;
  localNonce?: string;
  increase: boolean;
}
const same = (x: unknown, y: unknown) => canonicalJson(x) === canonicalJson(y);

/** Private to the inherited channel. A ticket is consumed before any await
 * on the confirmation path, including a failed or cancelled confirmation. */
export class FolderConsent {
  private readonly reviews?: FolderReview;
  private readonly apply?: FolderApply;
  private readonly recovery: FolderRecovery;
  private readonly exports: FolderExports;
  private readonly tickets = new Map<string, Ticket>();
  constructor(
    private ctx: FolderContext,
    private trusted: () => boolean,
  ) {
    if (ctx.relay) {
      this.reviews = new FolderReview(ctx.commands.roots, ctx.relay, trusted);
      this.apply = new FolderApply(this.reviews);
    }
    this.recovery = new FolderRecovery(ctx.commands.roots, ctx.connection, trusted);
    this.exports = new FolderExports(ctx.commands.roots, ctx.connection);
  }
  private async authenticate(identity: FolderDesktopIdentity, increase: boolean) {
    const { connection, identity: cached } = this.ctx;
    if (
      !this.trusted() ||
      identity.deviceId !== cached.deviceId ||
      identity.organizationId !== cached.organizationId ||
      identity.ownerId !== cached.ownerId
    )
      throw new FolderFault("denied");
    if (!connection.current()) {
      if (increase) throw new FolderFault("offline");
      if (!same(identity, cached)) throw new FolderFault("stale");
      return;
    }
    const verified = FolderDesktopIdentity.parse(await connection.request("identity"));
    if (!this.trusted() || !connection.current() || !same(verified, identity)) throw new FolderFault("stale");
    this.ctx.identity = verified;
  }
  private async prepare(request: Prepare) {
    const { intent, identity } = request;
    const { roots } = this.ctx.commands;
    let grants: FolderGrant[], alias: string, rootIdentity: string, localNonce: string | undefined;
    let increase = true;
    if (intent.kind === "choose") {
      await this.authenticate(identity, true);
      if (!request.root) throw new FolderFault("invalid");
      const { volume } = await roots.preview(request.root);
      rootIdentity = volume.identity;
      alias = intent.alias;
      grants = intent.grant ? [intent.grant] : [];
    } else {
      const { record, volume } = await roots.pinFolderRoot(intent.folderId);
      if (record.revoked || record.revision !== intent.revision) throw new FolderFault("stale");
      rootIdentity = volume.identity;
      alias = record.alias;
      localNonce = folderDigest(record);
      grants = record.grants.filter((g) => g.agentId !== intent.agentId);
      if (intent.grant) grants.push(intent.grant);
      else if (grants.length === record.grants.length) throw new FolderFault("stale");
      increase = !narrowerFolderGrants(record.grants, grants);
      if (increase && record.pendingSync) throw new FolderFault("stale");
      await this.authenticate(identity, increase);
    }
    grants = FolderGrants.parse(grants).sort((a, b) => a.agentId.localeCompare(b.agentId));
    if (increase && request.narrowOnly) throw new FolderFault("offline");
    if (
      !this.trusted() ||
      grants.some(
        (g) =>
          g.requesterId !== identity.ownerId ||
          (increase && !identity.agents.some((a) => a.agentId === g.agentId)),
      )
    )
      throw new FolderFault("denied");
    for (const [id, t] of this.tickets) if (t.summary.expiresAt <= Date.now()) this.tickets.delete(id);
    if (this.tickets.size >= 8) throw new FolderFault("busy");
    const ticket = randomUUID(),
      expiresAt = Date.now() + FOLDER_LIMITS.confirmationMs;
    const digest = folderDigest({
      ticket,
      expiresAt,
      request,
      grants,
      rootIdentity,
      localNonce: localNonce ?? null,
    });
    const summary = { kind: "confirm" as const, ticket, expiresAt, digest, grants, alias };
    this.tickets.set(ticket, { request, summary, rootIdentity, localNonce, increase });
    return summary;
  }
  async handle(input: FolderAuthorityRequest): Promise<FolderAuthorityReply> {
    try {
      const body = FolderAuthorityRequest.parse(input);
      switch (body.step) {
        case "apply-cancel":
          this.apply?.cancel(body);
          return { kind: "refused", code: "cancelled" };
        case "recovery-cancel":
          this.recovery.cancel(body);
          return { kind: "refused", code: "cancelled" };
        case "apply-review":
        case "apply-confirm":
        case "apply-interrupt":
          await this.authenticate(body.identity, true);
          if (!this.apply) throw new FolderFault("offline");
          if (body.step === "apply-review") return await this.apply.prepare(body.selection);
          if (body.step === "apply-interrupt")
            return { kind: "interrupted", accepted: this.apply.interrupt(body.proof) };
          return await this.apply.applyFolderSelection(body);
        case "recovery-list":
        case "recovery-review":
        case "recovery-confirm":
          await this.authenticate(body.identity, true);
          if (body.step === "recovery-list") return await this.recovery.list(body.query);
          if (body.step === "recovery-review") return await this.recovery.prepare(body.request);
          return await this.recovery.confirm(body);
      }
      if (body.step === "compare" || body.step === "compare-file") {
        await this.authenticate(body.identity, true);
        if (!this.reviews) throw new FolderFault("offline");
        const answer =
          body.step === "compare"
            ? await this.reviews.reviewFolderResult(body.target)
            : await this.reviews.detail(body.request);
        await this.authenticate(body.identity, true);
        return answer;
      }
      if (
        body.step === "export-preview" ||
        body.step === "export-review" ||
        body.step === "export-confirm" ||
        body.step === "export-cancel"
      ) {
        await this.authenticate(body.identity, true);
        return await this.exports.handle(body, () => this.trusted() && this.ctx.connection.current());
      }
      if (body.step === "access") {
        await this.authenticate(body.identity, false);
        const { commands, connection } = this.ctx;
        const local = [];
        for (const root of await commands.roots.list()) {
          if (!root.revision || root.revoked) continue;
          const { folderId, revision, grants, pendingSync } = root;
          const ready = await commands.roots
            .pinFolderRoot(folderId)
            .then(({ record }) => same(record, root))
            .catch(() => false);
          local.push({ folderId, revision, grants, pendingSync, ready });
        }
        if (!this.trusted()) throw new FolderFault("stale");
        return { kind: "access", local, connected: connection.current() };
      }
      if (body.step === "prepare") return await this.prepare(body);
      const current = this.tickets.get(body.ticket);
      this.tickets.delete(body.ticket);
      if (
        !current ||
        !this.trusted() ||
        body.digest !== current.summary.digest ||
        !same(body.identity, current.request.identity)
      )
        throw new FolderFault("stale");
      if (body.step === "cancel") throw new FolderFault("cancelled");
      const { request, summary, increase, rootIdentity, localNonce } = current;
      if (increase && body.narrowOnly) throw new FolderFault("offline");
      const valid = () =>
        this.trusted() && summary.expiresAt > Date.now() && (!increase || this.ctx.connection.current());
      if (!valid()) throw new FolderFault("expired");
      await this.authenticate(body.identity, increase);
      if (!valid()) throw new FolderFault("stale");
      const { commands } = this.ctx;
      const { intent } = request;
      const target =
        intent.kind === "choose"
          ? await commands.roots.register(request.root!, intent.alias, rootIdentity)
          : intent;
      const saved = await commands.change(
        target.folderId,
        intent.kind === "choose" ? 0 : intent.revision,
        summary.grants,
        false,
        localNonce,
        valid,
      );
      return {
        kind: "saved",
        folderId: saved.folderId,
        revision: saved.revision,
        pendingSync: saved.pendingSync,
      };
    } catch (e) {
      return { kind: "refused", code: e instanceof FolderFault ? e.code : "unavailable" };
    }
  }
}
