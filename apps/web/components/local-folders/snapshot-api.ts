import {
  canonicalJson,
  type FolderRefusal,
  type FolderSessionStatus,
  FolderSessionStatusList,
  type FolderView,
  type RuntimeId,
} from "@ocw/contracts";
import {
  type FolderDestinations,
  FolderExportOutcome,
  FolderExportPreview,
  FolderExportSelection,
} from "@ocw/contracts/folder-native";
import { api } from "@/lib/api";
import type { OcwDesktopApi } from "@/lib/desktop";

export type Destination = FolderDestinations["destinations"][number];
export type SnapshotDraft = {
  folderId: string;
  serviceDeviceId: string;
  runtime: RuntimeId | "";
  model: string;
  transport: "archive" | "git";
  ref: string;
};
export const newSnapshot: SnapshotDraft = {
  folderId: "",
  serviceDeviceId: "",
  runtime: "",
  model: "",
  transport: "archive",
  ref: "HEAD",
};
export function snapshotSelection(
  draft: SnapshotDraft,
  startId: string,
  folder: FolderView | undefined,
  destinations: readonly Destination[],
) {
  const { folderId, serviceDeviceId, runtime, model, transport, ref } = draft;
  if (
    !folder?.online ||
    folder.pendingSync ||
    folder.folderId !== folderId ||
    !destinations.some(
      (x) => x.serviceDeviceId === serviceDeviceId && x.runtime === runtime && x.models.includes(model),
    )
  )
    return null;
  const parsed = FolderExportSelection.safeParse({
    startId,
    folderId,
    revision: folder.revision,
    originDeviceId: folder.deviceId,
    serviceDeviceId,
    runtime,
    model,
    source: transport === "git" ? { kind: "git", ref } : { kind: "archive" },
  });
  return parsed.success ? parsed.data : null;
}
export function acceptSnapshotPreview(expected: FolderExportSelection, raw: unknown) {
  const parsed = FolderExportPreview.safeParse(raw);
  if (
    !parsed.success ||
    parsed.data.expiresAt <= Date.now() ||
    canonicalJson(expected) !== canonicalJson(parsed.data.selection)
  )
    return null;
  return parsed.data;
}
export async function confirmSnapshot(
  desktop: Pick<OcwDesktopApi, "confirmFolderExport">,
  preview: FolderExportPreview,
): Promise<FolderExportOutcome> {
  if (preview.expiresAt <= Date.now()) return { kind: "refused", code: "expired" };
  const startId = preview.selection.startId;
  const ack = FolderExportOutcome.safeParse(
    await desktop.confirmFolderExport?.({ startId, digest: preview.digest }),
  );
  if (!ack.success || (ack.data.kind === "started" && ack.data.startId !== startId))
    return { kind: "refused", code: "stale" };
  return ack.data;
}
export type StartAck = Extract<FolderExportOutcome, { kind: "started" }>;
type Projection = Pick<
  FolderSessionStatus,
  | "folderId"
  | "preparationId"
  | "generation"
  | "phase"
  | "originDeviceId"
  | "serviceDeviceId"
  | "sessionId"
  | "startId"
>;
export function matchingStart(
  ack: StartAck,
  expected: FolderExportSelection,
  status: Projection | undefined,
) {
  if (
    !status ||
    status.startId !== ack.startId ||
    expected.startId !== ack.startId ||
    status.preparationId !== ack.preparationId ||
    status.generation !== ack.generation ||
    status.folderId !== expected.folderId ||
    status.originDeviceId !== expected.originDeviceId ||
    status.serviceDeviceId !== expected.serviceDeviceId ||
    status.phase !== "executing"
  )
    return null;
  return status.sessionId;
}
export function exportProblem(code: FolderRefusal) {
  switch (code) {
    case "conflict":
      return "Check the Git revision and save a clean working tree and index. Review the transfer again.";
    case "changed":
    case "stale":
      return "The folder, account or people with access changed. Refresh the preview.";
    case "busy":
      return "This folder is already in use. Check the current server session.";
    case "unsupported":
      return "This source or drive is unsupported. Check Git and the local runtime on this computer.";
    case "expired":
      return "The preview expired. Refresh it to review the latest saved changes.";
    case "cancelled":
      return "Transfer cancelled. Nothing was sent.";
    case "limit":
      return "The folder exceeds the transfer limits. Choose a smaller folder.";
    case "offline":
      return "Reconnect this computer and the server, then check again.";
    case "missing":
      return "This folder could not be found. Choose it again on this computer.";
    case "denied":
      return "You no longer have access. Check your folder and server permissions.";
    default:
      return "The transfer could not be verified. Check the server status before trying again.";
  }
}

export const snapshotKey = (organizationId: string, ownerId: string) =>
  ["localFolderSessions", organizationId, ownerId] as const;
export async function getSnapshots(signal: AbortSignal) {
  return (await api.get("/api/v1/local-folders/sessions", { schema: FolderSessionStatusList, signal }))
    .sessions;
}
export function sourceHeld(s: FolderSessionStatus) {
  return s.phase !== "released" || !s.releasedAt || !s.originReleasedAt;
}

// Durable receipts can race a reconnect response. Never combine the facts
// of different preparations. An authoritative omission clears private data.
export function mergeStatuses(previous: unknown, fresh: unknown): FolderSessionStatus[] {
  const next = FolderSessionStatusList.parse({ sessions: fresh }).sessions;
  const old = FolderSessionStatusList.safeParse({ sessions: previous });
  if (!old.success || !next.length) return next;
  const rank = { preparing: 0, staged: 1, executing: 2, closing: 3, stopped: 4, released: 5 };
  const roots = new Map<string, number>();
  const root = (row: FolderSessionStatus) => row.originDeviceId + "." + row.folderId;
  for (const s of next) roots.set(root(s), Math.max(roots.get(root(s)) ?? 0, s.generation));
  const known = new Map(old.data.sessions.map((s) => [s.preparationId, s]));
  const rows = next.map((s) => {
    const was = known.get(s.preparationId);
    if (!was || root(was) !== root(s) || s.generation !== was.generation || s.baseline !== was.baseline)
      return s;
    if (rank[was.phase] > rank[s.phase] || (was.originReleasedAt && !s.originReleasedAt)) return was;
    if (was.disposition !== "waiting" && s.disposition === "waiting") return was;
    if (was.disposition !== "waiting" && was.disposition !== "pending" && s.disposition === "pending")
      return was;
    if (was.lastContactAt && s.lastContactAt && Date.parse(was.lastContactAt) > Date.parse(s.lastContactAt))
      return { ...s, lastContactAt: was.lastContactAt };
    return s;
  });
  for (const s of old.data.sessions) {
    const generation = roots.get(root(s));
    if (generation !== undefined && s.generation > generation) rows.unshift(s);
  }
  return rows;
}
