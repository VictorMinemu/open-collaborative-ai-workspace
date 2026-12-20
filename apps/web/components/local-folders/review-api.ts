import {
  canonicalFileName,
  canonicalJson,
  type FolderFile,
  FolderPendingResults,
  type FolderRefusal,
  FolderResultDiscard,
  type FolderSessionStatus,
  folderBytes,
  folderTreeAllowed,
  Ok,
} from "@ocw/contracts";
import {
  FolderApplication,
  type FolderComparison,
  FolderComparisonFileOutcome,
  FolderComparisonOutcome,
  type FolderComparisonProof,
  FolderComparisonTarget,
  FolderDevice,
  FolderInterruptOutcome,
  FolderSelection,
  type FolderSelectionChoice,
} from "@ocw/contracts/folder-native";
import { api } from "@/lib/api";
import type { OcwDesktopApi } from "@/lib/desktop";
import { type FolderScope, folderIdentityMatches } from "./api";
import { folderDigest } from "./file-digest";

export type ReviewBridge = Pick<
  OcwDesktopApi,
  | "localFolderDevice"
  | "compareFolderResult"
  | "compareFolderFile"
  | "applyFolderSelection"
  | "stopFolderSelection"
  | "saveFolderRecovery"
  | "listFolderRecovery"
>;
export interface ReviewContext {
  scope: FolderScope;
  status: FolderSessionStatus;
  now: () => number;
}
export type Decisions = ReadonlyMap<string, FolderSelectionChoice>;

export class ReviewError extends Error {
  constructor(readonly code: FolderRefusal) {
    super("Folder review unavailable");
  }
}
function check(ok: unknown, code: FolderRefusal = "stale"): asserts ok {
  if (!ok) throw new ReviewError(code);
}
function resultTarget(status: FolderSessionStatus, now: number) {
  const { resultId, generation, originDeviceId, preparationId } = status;
  check(status.phase === "released" && status.releasedAt && status.disposition === "pending");
  check(status.expiresAt && Date.parse(status.expiresAt) > now, "expired");
  return FolderComparisonTarget.parse({ resultId, generation, originDeviceId, preparationId });
}
export async function localSource(
  bridge: ReviewBridge,
  who: FolderScope,
  folderId: string,
  revision?: number,
) {
  const device = FolderDevice.safeParse(await bridge.localFolderDevice?.());
  check(device.success && folderIdentityMatches(device.data, who), "denied");
  check(device.data.connected, "offline");
  const sources = device.data.local.filter((f) => f.folderId === folderId);
  const source = sources[0];
  check(
    sources.length === 1 &&
      source?.ready &&
      !source.pendingSync &&
      (revision === undefined || source.revision === revision),
    "missing",
  );
  return source.revision;
}
export const reviewProof = ({ target, digest, previewId }: FolderComparison): FolderComparisonProof => ({
  target,
  digest,
  previewId,
});
function current(c: ReviewContext, preview: FolderComparison) {
  const { status, scope } = c;
  check(status.originDeviceId === scope.deviceId && !!status.originReleasedAt);
  check(
    canonicalJson(resultTarget(status, c.now())) === canonicalJson(preview.target) &&
      preview.folderId === status.folderId &&
      preview.baseline === status.baseline &&
      preview.expiresAt === status.expiresAt,
  );
  check(preview.validUntil > c.now(), "expired");
}
export async function loadComparison(c: ReviewContext, bridge: ReviewBridge) {
  const { scope, status } = c;
  check(
    status.originDeviceId === scope.deviceId && !!status.originReleasedAt && bridge.compareFolderResult,
    "denied",
  );
  const revision = await localSource(bridge, scope, status.folderId);
  const result = FolderComparisonOutcome.parse(
    await bridge.compareFolderResult(resultTarget(status, c.now())),
  );
  if (result.kind === "refused") throw new ReviewError(result.code);
  await localSource(bridge, scope, status.folderId, revision);
  current(c, result);
  return result;
}
async function matches(meta: FolderFile | null, text: string | null) {
  if (meta === null) return text === null;
  return text !== null && meta.bytes === folderBytes(text) && meta.sha256 === (await folderDigest(text));
}
export async function loadDetail(
  c: ReviewContext,
  bridge: ReviewBridge,
  preview: FolderComparison,
  itemId: string,
) {
  current(c, preview);
  const item = preview.items.find((i) => i.itemId === itemId);
  check(
    bridge.compareFolderFile && item && (item.status === "ready" || item.status === "conflict"),
    "denied",
  );
  const revision = await localSource(bridge, c.scope, c.status.folderId);
  const request = { ...reviewProof(preview), itemId };
  const file = FolderComparisonFileOutcome.parse(await bridge.compareFolderFile(request));
  if (file.kind === "refused") throw new ReviewError(file.code);
  check(
    file.validUntil === preview.validUntil &&
      file.itemId === itemId &&
      file.digest === request.digest &&
      file.previewId === request.previewId &&
      canonicalJson(request.target) === canonicalJson(file.target),
  );
  check(
    (await matches(item.change.before, file.base)) &&
      (await matches(item.change.after, file.returned)) &&
      (await matches(item.saved, file.saved)) &&
      (await matches(item.destination, file.destination)),
  );
  await localSource(bridge, c.scope, c.status.folderId, revision);
  current(c, preview);
  return file;
}

/** Only choices for inspected entries in this comparison are eligible.
 * A selection is submitted in manifest order, independent of click order. */
export function reviewSelection(
  preview: FolderComparison,
  decisions: Decisions,
  viewed: ReadonlySet<string>,
  now: number,
) {
  if (!decisions.size || now >= preview.validUntil) return null;
  const choices: FolderSelectionChoice[] = [];
  const occupied = new Set(
    preview.items
      .flatMap((i) => [i.change.before, i.change.after])
      .flatMap((f) => (f ? [canonicalFileName(f.path)] : [])),
  );
  const targets: string[] = [];
  for (const { itemId, status, change } of preview.items) {
    const choice = decisions.get(itemId);
    if (!choice) continue;
    if (choice.itemId !== itemId || !viewed.has(itemId) || (status !== "ready" && status !== "conflict"))
      return null;
    if (choice.decision === "apply") {
      if (status !== "ready" || choice.remove !== (change.kind === "removed" || change.kind === "renamed"))
        return null;
      if (change.after) targets.push(change.after.path);
    } else if (choice.decision === "copy") {
      if (!change.after || occupied.has(canonicalFileName(choice.path))) return null;
      targets.push(choice.path);
    }
    choices.push(choice);
  }
  if (choices.length !== decisions.size || !folderTreeAllowed(targets)) return null;
  const selection = FolderSelection.safeParse({ ...reviewProof(preview), choices });
  return selection.success ? selection.data : null;
}
export async function confirmSelection(
  c: ReviewContext,
  bridge: ReviewBridge,
  preview: FolderComparison,
  decisions: Decisions,
  viewed: ReadonlySet<string>,
  active: () => boolean = () => true,
) {
  current(c, preview);
  const revision = await localSource(bridge, c.scope, c.status.folderId);
  const selection = reviewSelection(preview, decisions, viewed, c.now());
  check(selection && active() && bridge.applyFolderSelection);
  const result = FolderApplication.parse(await bridge.applyFolderSelection(selection));
  if (result.kind === "refused") throw new ReviewError(result.code);
  const { receipt } = result;
  check(
    receipt.resultId === preview.target.resultId &&
      receipt.generation === preview.target.generation &&
      receipt.items.length === selection.choices.length &&
      receipt.items.every((r, i) => r.itemId === selection.choices[i]?.itemId),
  );
  await localSource(bridge, c.scope, c.status.folderId, revision);
  return result;
}
export async function interruptSelection(bridge: ReviewBridge, preview: FolderComparison) {
  const stopped = FolderInterruptOutcome.parse(await bridge.stopFolderSelection?.(reviewProof(preview)));
  check(stopped.kind === "interrupted" && stopped.accepted, "unavailable");
}
export async function pendingReviews(deviceId: string, signal: AbortSignal) {
  return (
    await api.get("/api/v1/local-folders/results?originDeviceId=" + encodeURIComponent(deviceId), {
      signal,
      schema: FolderPendingResults,
    })
  ).results;
}
export function pendingReview(
  status: FolderSessionStatus,
  results: FolderPendingResults["results"] | undefined,
) {
  return results?.find(
    (r) =>
      r.resultId === status.resultId &&
      r.originDeviceId === status.originDeviceId &&
      r.folderId === status.folderId &&
      r.generation === status.generation &&
      r.preparationId === status.preparationId &&
      r.expiresAt === status.expiresAt,
  );
}
export async function discardReturned(
  status: FolderSessionStatus,
  send: (url: string, body: FolderResultDiscard) => Promise<unknown> = (url, body) =>
    api.post(url, { body, schema: Ok }),
  now = Date.now(),
) {
  const { resultId, ...ref } = resultTarget(status, now);
  const body = FolderResultDiscard.parse({ ...ref, confirm: true });
  Ok.parse(await send("/api/v1/local-folders/results/" + resultId + "/discard", body));
}
export function reviewProblem(error: unknown) {
  if (error instanceof ReviewError) {
    switch (error.code) {
      case "cancelled":
        return "Confirmation cancelled. No changes were made.";
      case "busy":
        return "The folder is in use. Wait for release, then compare again.";
      case "offline":
        return "Reconnect the original computer to check the saved files.";
      case "denied":
        return "Check folder access on the original computer.";
      case "expired":
        return "This comparison expired. Compare again before choosing changes.";
      case "stale":
      case "changed":
      case "conflict":
        return "The saved files or review changed. Compare again before choosing changes.";
      case "missing":
        return "Check the original folder on this computer and reconnect.";
    }
  }
  return "The comparison is incomplete. Check the original computer, then compare again.";
}
