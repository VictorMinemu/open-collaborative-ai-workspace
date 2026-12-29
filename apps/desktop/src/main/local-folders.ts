// The renderer can request a native dialog. Only main holds the picker result,
// the launch channel and the ability to confirm a prepared action.
import type { Duplex } from "node:stream";
import { type FolderChannel, folderChannel, folderDigest } from "@ocw/contracts/folder-channel";
import {
  FolderAuthorityReply,
  type FolderConsentPreview,
  FolderDesktopIdentity,
  FolderIntent,
  FolderOutcome,
} from "@ocw/contracts/folder-native";

/** A single launch owns both ends of the anonymous pipe. A verified status
 * client cannot create one. Each navigation retires the outstanding calls,
 * even if a native dialog is still waiting for a decision. */
export class DesktopFolderPipe {
  private readonly channel: FolderChannel;
  private controller = new AbortController();
  private closed = false;

  constructor(
    private readonly instanceId: string,
    private readonly pipe: Duplex,
    secret: string,
    private readonly retired: () => void,
  ) {
    this.channel = folderChannel(pipe, secret);
    pipe.once("end", this.close);
    pipe.once("error", this.close);
    pipe.once("close", this.close);
  }

  matches(instanceId: string | undefined) {
    return (
      instanceId === this.instanceId &&
      !this.closed &&
      !this.pipe.destroyed &&
      !this.pipe.readableEnded &&
      !this.pipe.writableEnded
    );
  }

  readonly request: FolderChannel["request"] = async (body, trusted) => {
    const { signal } = this.controller;
    const current = () => !signal.aborted && this.matches(this.instanceId) && trusted();
    const result = await this.channel.request(body, current);
    if (!current()) throw new Error("Folder channel unavailable");
    return result;
  };

  async run<T>(work: (current: () => boolean, signal: AbortSignal) => Promise<T>) {
    const { signal } = this.controller;
    const current = () => !signal.aborted && this.matches(this.instanceId);
    if (!current()) return unavailable;
    const cancelled = Promise.withResolvers<typeof unavailable>();
    const stop = () => cancelled.resolve(unavailable);
    signal.addEventListener("abort", stop, { once: true });
    try {
      const result = await Promise.race([work(current, signal), cancelled.promise]);
      return current() ? result : unavailable;
    } catch {
      return unavailable;
    } finally {
      signal.removeEventListener("abort", stop);
    }
  }

  invalidate() {
    const old = this.controller;
    this.controller = new AbortController();
    old.abort();
  }

  readonly close = () => {
    if (this.closed) return;
    this.closed = true;
    this.controller.abort();
    this.channel.close();
    this.retired();
  };
}

export interface FolderMainContext {
  trusted: () => boolean;
  narrowOnly?: () => boolean;
  identity: () => Promise<FolderDesktopIdentity>;
  choose: () => Promise<string | null>;
  confirm: (text: string) => Promise<boolean>;
  request: FolderChannel["request"];
}
function summary(identity: FolderDesktopIdentity, preview: FolderConsentPreview, root?: string) {
  const grants = preview.grants.map((g) => {
    const agent = identity.agents.find((a) => a.agentId === g.agentId);
    if (!agent || g.requesterId !== identity.ownerId) throw new Error("Invalid agent");
    return agent.name + " (" + agent.agentId + ") — " + g.rights.join(", ");
  });
  return [
    preview.alias + " on " + identity.deviceName,
    ...(root ? [root] : []),
    "Owner  " + identity.ownerName + " (" + identity.ownerId + ")",
    ...(grants.length ? grants : ["Keep private"]),
    "Every write requires a separate approval. No snapshot is sent.",
  ].join("\n");
}
export async function confirmFolderConsent(raw: unknown, ctx: FolderMainContext): Promise<FolderOutcome> {
  try {
    const intent = FolderIntent.parse(raw);
    if (!ctx.trusted()) throw Error();
    const identity = FolderDesktopIdentity.parse(await ctx.identity());
    if (!ctx.trusted()) throw Error();
    const current = async () =>
      ctx.trusted() &&
      folderDigest(identity) === folderDigest(FolderDesktopIdentity.parse(await ctx.identity())) &&
      ctx.trusted();
    const narrow = () => (ctx.narrowOnly?.() ? { narrowOnly: true as const } : {});
    const root = intent.kind === "choose" ? await ctx.choose() : undefined;
    if (root === null) return { kind: "refused", code: "cancelled" };
    if (!(await current())) throw Error();
    const preview = FolderAuthorityReply.parse(
      await ctx.request(
        { step: "prepare", intent, identity, ...narrow(), ...(root ? { root } : {}) },
        ctx.trusted,
      ),
    );
    if (preview.kind === "refused") return preview;
    if (preview.kind !== "confirm" || preview.expiresAt <= Date.now() || !(await current())) throw Error();
    const { ticket, digest } = preview;
    const approved = await ctx.confirm(summary(identity, preview, root));
    if (!(await current()) || preview.expiresAt <= Date.now()) throw Error();
    if (!approved) {
      await ctx.request({ step: "cancel", ticket, digest, identity }, ctx.trusted).catch(() => undefined);
      return { kind: "refused", code: "cancelled" };
    }
    const result = FolderOutcome.parse(
      await ctx.request({ step: "confirm", ticket, digest, identity, ...narrow() }, ctx.trusted),
    );
    if (!(await current())) throw Error();
    return result;
  } catch {
    return { kind: "refused", code: "unavailable" };
  }
}

import {
  FolderExportOutcome,
  type FolderExportPreview,
  FolderExportProof,
  FolderExportSelection,
  FolderPreviewOutcome,
} from "@ocw/contracts/folder-native";

type ExportContext = Omit<FolderMainContext, "choose">;
const unavailable = { kind: "refused" as const, code: "unavailable" as const };
async function exportSubject(ctx: ExportContext) {
  if (!ctx.trusted() || ctx.narrowOnly?.()) throw Error();
  const identity = FolderDesktopIdentity.parse(await ctx.identity());
  const current = async () =>
    ctx.trusted() &&
    !ctx.narrowOnly?.() &&
    folderDigest(identity) === folderDigest(FolderDesktopIdentity.parse(await ctx.identity())) &&
    ctx.trusted() &&
    !ctx.narrowOnly?.();
  if (!ctx.trusted() || ctx.narrowOnly?.()) throw Error();
  return { identity, current };
}
export async function previewFolderExport(raw: unknown, ctx: ExportContext): Promise<FolderPreviewOutcome> {
  try {
    const selection = FolderExportSelection.parse(raw),
      { identity, current } = await exportSubject(ctx);
    if (selection.originDeviceId !== identity.deviceId) return unavailable;
    const preview = FolderPreviewOutcome.parse(
      await ctx.request({ step: "export-preview", identity, selection }, ctx.trusted),
    );
    if (!(await current())) return unavailable;
    if (preview.kind === "refused") return preview;
    if (preview.expiresAt <= Date.now() || folderDigest(selection) !== folderDigest(preview.selection))
      return unavailable;
    return preview;
  } catch {
    return unavailable;
  }
}
function exportSummary(preview: FolderExportPreview, identity: FolderDesktopIdentity) {
  const { selection: i, exclusions: e } = preview;
  return [
    preview.alias + " on " + identity.deviceName,
    "Owner  " + identity.ownerName + " (" + identity.ownerId + ")",
    "Destination  " + preview.serviceName + " (" + i.serviceDeviceId + ")",
    "Service owner  " + preview.serviceOwnerName + " (" + preview.serviceOwnerId + ")",
    "The service owner and " +
      preview.administrators +
      " administrator" +
      (preview.administrators === 1 ? "" : "s") +
      " may view this session. Administrator access is audited.",
    i.source.kind === "archive"
      ? "Folder archive"
      : "Git revision  " + i.source.ref + " at " + preview.commit,
    i.runtime +
      " · " +
      i.model +
      " · Workspace account through the model proxy. Workspace usage limits apply.",
    preview.files + " files · " + preview.bytes + " bytes",
    "Excluded  " + e.protected + " protected, " + e.binary + " binary, " + e.unsafe + " unsupported",
    "Baseline  " + preview.baseline,
    "Save open files first. Tandem can compare saved changes only.",
    "Tandem edits are locked while the server works. Returning changes requires a separate review.",
    "Incomplete uploads expire after 24 hours. Pending changes expire after 7 days.",
  ].join("\n");
}
export async function confirmFolderExport(raw: unknown, ctx: ExportContext): Promise<FolderExportOutcome> {
  try {
    const proof = FolderExportProof.parse(raw),
      { identity, current } = await exportSubject(ctx);
    const review = FolderAuthorityReply.parse(
      await ctx.request({ step: "export-review", identity, proof }, ctx.trusted),
    );
    if (review.kind === "refused") return review;
    if (review.kind !== "confirm-export") return unavailable;
    const { ticket, preview } = review;
    const { digest, selection } = preview;
    const valid = async () =>
      digest === proof.digest &&
      selection.startId === proof.startId &&
      selection.originDeviceId === identity.deviceId &&
      (await current()) &&
      Date.now() < preview.expiresAt;
    if (!(await valid())) return { kind: "refused", code: "stale" };
    const approved = await ctx.confirm(exportSummary(preview, identity));
    if (!(await valid())) return { kind: "refused", code: "stale" };
    if (!approved) {
      await ctx
        .request({ step: "export-cancel", identity, ticket, digest }, ctx.trusted)
        .catch(() => undefined);
      return { kind: "refused", code: "cancelled" };
    }
    const result = FolderExportOutcome.parse(
      await ctx.request({ step: "export-confirm", identity, ticket, digest }, ctx.trusted),
    );
    if (!(await current()) || (result.kind === "started" && result.startId !== proof.startId))
      return unavailable;
    return result;
  } catch {
    return unavailable;
  }
}

import {
  FolderComparisonFileOutcome,
  FolderComparisonOutcome,
  FolderComparisonRequest,
  FolderComparisonTarget,
} from "@ocw/contracts/folder-native";

/** Trust, device pairing and current account must all survive the round trip,
 * even when an immutable result was already downloaded on this computer. */
export async function compareFolderResult(
  raw: unknown,
  ctx: ExportContext,
): Promise<FolderComparisonOutcome> {
  try {
    const target = FolderComparisonTarget.parse(raw),
      { identity, current } = await exportSubject(ctx);
    if (target.originDeviceId !== identity.deviceId) return unavailable;
    const result = FolderComparisonOutcome.parse(
      await ctx.request({ step: "compare", identity, target }, ctx.trusted),
    );
    if (!(await current())) return unavailable;
    if (result.kind === "refused") return result;
    if (result.validUntil <= Date.now() || folderDigest(target) !== folderDigest(result.target))
      return unavailable;
    return result;
  } catch {
    return unavailable;
  }
}
export async function compareFolderFile(
  raw: unknown,
  ctx: ExportContext,
): Promise<FolderComparisonFileOutcome> {
  try {
    const request = FolderComparisonRequest.parse(raw),
      { identity, current } = await exportSubject(ctx);
    if (request.target.originDeviceId !== identity.deviceId) return unavailable;
    const response = FolderComparisonFileOutcome.parse(
      await ctx.request({ step: "compare-file", identity, request }, ctx.trusted),
    );
    if (!(await current())) return unavailable;
    if (response.kind === "refused") return response;
    const { target, previewId, digest, itemId } = response;
    if (
      response.validUntil <= Date.now() ||
      folderDigest(request) !== folderDigest({ target, previewId, digest, itemId })
    )
      return unavailable;
    return response;
  } catch {
    return unavailable;
  }
}

import {
  FolderApplication,
  type FolderApplyConfirmation,
  FolderComparisonProof,
  FolderCopyOutcome,
  FolderInterruptOutcome,
  FolderRecoveryOutcome,
  FolderRecoveryQuery,
  FolderRecoveryRequest,
  FolderSelection,
} from "@ocw/contracts/folder-native";

function applicationSummary(confirmation: FolderApplyConfirmation, identity: FolderDesktopIdentity) {
  const { alias, baseline, items, selection } = confirmation;
  const lines = items.map(({ change }, i) => {
    const choice = selection.choices[i]!;
    const path = (change.before ?? change.after).path;
    if (choice.decision === "keep") return "Keep local  " + path;
    if (choice.decision === "copy") return "Save a copy  " + change.after!.path + " → " + choice.path;
    switch (change.kind) {
      case "renamed":
        return "Rename  " + change.before.path + " → " + change.after.path + " (remove original)";
      case "added":
        return "Add  " + path;
      case "removed":
        return "Remove  " + path;
      case "edited":
        return "Replace  " + path;
      case "mode":
        return (
          "Change mode  " +
          path +
          " (" +
          change.before.mode.toString(8) +
          " → " +
          change.after.mode.toString(8) +
          ")"
        );
    }
    throw Error("Unsupported folder selection");
  });
  const removed = selection.choices.filter((c) => c.decision === "apply" && c.remove).length;
  return [
    alias + " on " + identity.deviceName,
    "Owner  " + identity.ownerName + " (" + identity.ownerId + ")",
    "Result  " + selection.target.resultId + " · generation " + selection.target.generation,
    "Baseline  " + baseline,
    items.length + " selected · " + removed + " original names removed",
    "Save open files first. Tandem cannot see unsaved edits. Earlier copies remain available in Recovery.",
    "A conflict stops the remaining changes. Files already applied stay in place.",
    ...lines,
  ].join("\n");
}

export async function applyFolderSelection(raw: unknown, ctx: ExportContext): Promise<FolderApplication> {
  try {
    const selection = FolderSelection.parse(raw),
      { identity, current } = await exportSubject(ctx);
    if (selection.target.originDeviceId !== identity.deviceId) return unavailable;
    const preview = FolderAuthorityReply.parse(
      await ctx.request({ step: "apply-review", identity, selection }, ctx.trusted),
    );
    if (preview.kind === "refused") return preview;
    if (preview.kind !== "confirm-apply") return unavailable;
    const { ticket, digest, validUntil } = preview;
    const cancel = () =>
      ctx.request({ step: "apply-cancel", identity, ticket, digest }, ctx.trusted).catch(() => undefined);
    if (
      folderDigest(preview.selection) !== folderDigest(selection) ||
      !(await current()) ||
      validUntil <= Date.now()
    ) {
      await cancel();
      return { kind: "refused", code: "stale" };
    }
    const accepted = await ctx.confirm(applicationSummary(preview, identity));
    if (!accepted || !(await current()) || validUntil <= Date.now()) {
      await cancel();
      return { kind: "refused", code: accepted ? "stale" : "cancelled" };
    }
    const answer = FolderApplication.parse(
      await ctx.request({ step: "apply-confirm", identity, ticket, digest }, ctx.trusted),
    );
    if (!(await current())) return unavailable;
    if (answer.kind === "refused") return answer;
    const { receipt } = answer;
    if (
      receipt.resultId !== selection.target.resultId ||
      receipt.generation !== selection.target.generation ||
      receipt.selectionId !== preview.selectionId ||
      receipt.items.length !== selection.choices.length ||
      receipt.items.some((item, i) => selection.choices[i]?.itemId !== item.itemId)
    )
      return unavailable;
    return answer;
  } catch {
    return unavailable;
  }
}

export async function stopFolderSelection(raw: unknown, ctx: ExportContext): Promise<FolderInterruptOutcome> {
  try {
    const proof = FolderComparisonProof.parse(raw),
      { identity, current } = await exportSubject(ctx);
    if (proof.target.originDeviceId !== identity.deviceId) return unavailable;
    const reply = FolderInterruptOutcome.parse(
      await ctx.request({ step: "apply-interrupt", identity, proof }, ctx.trusted),
    );
    return (await current()) ? reply : unavailable;
  } catch {
    return unavailable;
  }
}

export async function listFolderRecovery(raw: unknown, ctx: ExportContext): Promise<FolderRecoveryOutcome> {
  try {
    const query = FolderRecoveryQuery.parse(raw),
      { identity, current } = await exportSubject(ctx);
    if (query.originDeviceId !== identity.deviceId) return unavailable;
    const response = FolderRecoveryOutcome.parse(
      await ctx.request({ step: "recovery-list", identity, query }, ctx.trusted),
    );
    if (
      !(await current()) ||
      (response.kind === "recovery" && folderDigest(response.query) !== folderDigest(query))
    )
      return unavailable;
    return response;
  } catch {
    return unavailable;
  }
}

export async function saveFolderRecovery(raw: unknown, ctx: ExportContext): Promise<FolderCopyOutcome> {
  try {
    const request = FolderRecoveryRequest.parse(raw),
      { identity, current } = await exportSubject(ctx);
    if (request.originDeviceId !== identity.deviceId) return unavailable;
    const preview = FolderAuthorityReply.parse(
      await ctx.request({ step: "recovery-review", identity, request }, ctx.trusted),
    );
    if (preview.kind === "refused") return preview;
    if (preview.kind !== "confirm-copy") return unavailable;
    const { ticket, digest, source, validUntil } = preview;
    const cancel = () =>
      ctx.request({ step: "recovery-cancel", identity, ticket, digest }, ctx.trusted).catch(() => undefined);
    if (
      folderDigest(preview.request) !== folderDigest(request) ||
      !(await current()) ||
      validUntil <= Date.now()
    ) {
      await cancel();
      return { kind: "refused", code: "stale" };
    }
    const accepted = await ctx.confirm(
      [
        preview.alias + " on " + identity.deviceName,
        "Owner  " + identity.ownerName,
        "Recovery copy  " + source.path + " (" + source.bytes + " bytes)",
        "Saved  " + source.createdAt,
        "New file  " + request.path,
        "The original and recovery copy stay in place. An existing file will never be replaced.",
      ].join("\n"),
    );
    if (!accepted || !(await current()) || validUntil <= Date.now()) {
      await cancel();
      return { kind: "refused", code: accepted ? "stale" : "cancelled" };
    }
    const response = FolderCopyOutcome.parse(
      await ctx.request({ step: "recovery-confirm", identity, ticket, digest }, ctx.trusted),
    );
    if (
      !(await current()) ||
      (response.kind === "copied" && (request.id !== response.id || request.path !== response.path))
    )
      return unavailable;
    return response;
  } catch {
    return unavailable;
  }
}
