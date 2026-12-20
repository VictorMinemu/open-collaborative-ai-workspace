"use client";

import {
  ChannelSummary,
  EventTypes,
  Id,
  INSTALLED_WORKSPACE_ORIGIN,
  type Message,
  PostArtifactResultRequest,
  PostArtifactResultResponse,
  SessionArtifactGrantRequest,
  SessionArtifactItem,
  SessionArtifactLink,
  SessionArtifactLinkRequest,
  SessionArtifactList,
  SessionArtifactPublishRequest,
  SessionArtifactRevokeRequest,
  SessionArtifactShare,
  type SessionArtifactSharing,
  SessionArtifactTransferStatus,
  sessionArtifactContentType,
  ThreadResponse,
  WorkSessionAccessChanged,
  type WorkSessionFileLookupResult,
  WorkSessionVisibilityView,
} from "@ocw/contracts";
import type { TopicFrame } from "@ocw/realtime-client";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import { ApiRequestError, api, isApiError } from "./api";
import { getRuntimeConfig } from "./config";
import type { TranscriptRead } from "./live-answers";
import { useTopic } from "./realtime";
import { runtimeHttpUrl } from "./runtime-config";
import { deviceListKey, type WorkSessionScope, wzKeys } from "./workzone-queries";

export type ArtifactFile = WorkSessionFileLookupResult["files"][number];
export type ArtifactPerson = { userId: string; name: string; self?: boolean };
export type ArtifactPolicy = Extract<SessionArtifactSharing, { recipientIds: string[] }>;
export type ArtifactChange = (
  item: SessionArtifactItem,
  recipientId: string,
  action: "grant" | "revoke",
) => Promise<void>;
export interface ArtifactSnapshot {
  status: "loading" | "ready" | "unavailable" | "failed";
  items: SessionArtifactItem[];
  participants: ArtifactPerson[];
  policy?: SessionArtifactSharing;
  notice?: string;
  busy?: string;
  preview?: { item: SessionArtifactItem; text: string };
  review?: ResultReview;
}
const empty: ArtifactSnapshot = { status: "loading", items: [], participants: [] };
const unavailable = "File access is unavailable. Check your session permissions.";
const changed = "File access changed. Review the current list and choose again.";
const uncertain = "Couldn’t confirm the transfer. Check Session files before choosing again.";
const transferring = "Transferring and verifying the file…";
const reviewAgain = "File storage changed. Review the policy and choose recipients again.";
const alreadyPosted = "Result already posted. You can still manage file access.";
const base = (id: string) => `/api/v1/work-sessions/${id}/artifacts`;
const expired = (date: string) => !(Date.parse(date) > Date.now());
const denied = (error: unknown) => isApiError(error, 401) || isApiError(error, 403) || isApiError(error, 404);
const enabled = (policy?: SessionArtifactSharing): policy is ArtifactPolicy =>
  !!policy && "recipientIds" in policy;

function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    function cancel() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      resolve();
    }, ms);
    signal.addEventListener("abort", cancel, { once: true });
  });
}

// A rights refresh may replace the entire Files panel. Only keep an opaque
// receipt across it, scoped to this login and bounded by the original deadline.
type Receipt = { transferId: string; deadline: number };
type PendingReceipt = { value: Receipt; timer: ReturnType<typeof setTimeout> };
const receiptsByClient = new WeakMap<QueryClient, Map<string, PendingReceipt>>();
function transferReceipt(scope: WorkSessionScope, qc?: QueryClient) {
  const entries = (qc && receiptsByClient.get(qc)) ?? new Map<string, PendingReceipt>();
  if (qc) receiptsByClient.set(qc, entries);
  const key = JSON.stringify([scope.login, scope.viewer, scope.id]);
  const clear = () => {
    const current = entries.get(key);
    if (current) clearTimeout(current.timer);
    entries.delete(key);
  };
  return {
    read: () => entries.get(key)?.value,
    clear,
    keep(next: Receipt) {
      const prior = entries.get(key)?.value;
      if (prior && prior.transferId === next.transferId && prior.deadline === next.deadline) return;
      clear();
      entries.set(key, { value: next, timer: setTimeout(clear, Math.max(0, next.deadline - Date.now())) });
    },
  };
}

async function checkTransfer(
  id: string,
  request: { body: SessionArtifactPublishRequest; deadline: number } | Receipt,
  signal: AbortSignal,
  waiting: (receipt: Receipt) => void,
) {
  // One submit only. A lost response or a timeout must never become a second upload.
  const timeout = new AbortController();
  let { deadline } = request;
  const active = AbortSignal.any([signal, timeout.signal]);
  const end = () => timeout.abort();
  let timer = setTimeout(end, Math.max(0, deadline - Date.now()));
  try {
    const path = base(id);
    let result: SessionArtifactTransferStatus =
      "body" in request
        ? SessionArtifactTransferStatus.parse(await api.post(path, { body: request.body, signal: active }))
        : { status: "pending", transferId: request.transferId, expiresAt: new Date(deadline).toISOString() };
    const transferId = result.transferId;
    while (result.status === "pending") {
      active.throwIfAborted();
      deadline = Math.min(deadline, Date.parse(result.expiresAt));
      clearTimeout(timer);
      if (deadline <= Date.now()) return uncertain;
      waiting({ transferId, deadline });
      timer = setTimeout(end, deadline - Date.now());
      await pause(1000, active);
      result = SessionArtifactTransferStatus.parse(
        await api.get(`${path}/transfers/${transferId}`, { signal: active }),
      );
      if (result.transferId !== transferId) return uncertain;
    }
    active.throwIfAborted();
    if (result.status === "published") return "File published in Session files.";
    switch (result.error) {
      case "source_changed":
      case "expired":
        return "The selection changed or expired. Search and select the file again.";
      case "storage_disabled":
        return "File storage is disabled for this workspace.";
      case "policy_changed":
      case "access_denied":
        return changed;
      case "unsafe_content":
      case "too_large":
        return "The file did not pass the content or size checks. Choose another file.";
      default:
        return "The transfer failed. Check the host and select the file again.";
    }
  } finally {
    clearTimeout(timer);
  }
}

function abortAccess() {
  return new ApiRequestError(403, "file_unavailable", "File access is unavailable.");
}

async function responseBytes(response: Response, expected: number, signal: AbortSignal) {
  const reader = response.body?.getReader();
  if (!reader) throw abortAccess();
  const bytes = new Uint8Array(expected);
  let at = 0;
  const stop = () => void reader.cancel().catch(() => {});
  signal.addEventListener("abort", stop, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      if (!value.length || value.length > expected - at) throw abortAccess();
      bytes.set(value, at);
      at += value.length;
    }
    if (at !== expected) throw abortAccess();
    return bytes;
  } catch (error) {
    bytes.fill(0);
    stop();
    throw error;
  } finally {
    signal.removeEventListener("abort", stop);
    reader.releaseLock();
  }
}

// As in file-mutations, the browser saves an inert blob. The URL is scoped
// to a single click and is revoked earlier if the file or viewer disappears.
function saveOriginal(bytes: Uint8Array<ArrayBuffer>, filename: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const anchor = document.createElement("a");
  const url = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
  function release() {
    clearTimeout(timer);
    signal.removeEventListener("abort", release);
    URL.revokeObjectURL(url);
  }
  const timer = setTimeout(release, 1000);
  signal.addEventListener("abort", release, { once: true });
  try {
    anchor.href = url;
    anchor.download = filename;
    anchor.rel = "noopener";
    document.body.append(anchor);
    signal.throwIfAborted();
    anchor.click();
  } finally {
    anchor.remove();
  }
}

// Reverse only the five escapes emitted by the bounded excerpt encoder.
// One pass preserves literal references. Both views render React text nodes.
const previewCharacters: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
};
function previewText(text: string) {
  return text.replace(/&(?:amp|lt|gt|quot|#39);/g, (match) => previewCharacters[match] ?? match);
}

/** Only the activated control may mint a fresh link. Keep the notice origin
 * on a result-card request, never substitute direct session access for it. */
export async function readSessionArtifact(
  scope: WorkSessionScope,
  input: SessionArtifactItem,
  action: SessionArtifactLinkRequest["action"],
  signal: AbortSignal,
  origin?: SessionArtifactLinkRequest["origin"],
): Promise<string | null | undefined> {
  const item = SessionArtifactItem.parse(input);
  const { apiUrl, workspace } = getRuntimeConfig();
  if (
    !Id.safeParse(scope.id).success ||
    (action === "download" && !item.canDownload) ||
    sessionArtifactContentType(item.filename) !== item.contentType
  )
    throw abortAccess();
  const lifetime = AbortSignal.any([scope.signal, signal]);
  const check = () => {
    lifetime.throwIfAborted();
    const current = getRuntimeConfig();
    if (
      !scope.viewer ||
      !scope.current() ||
      expired(item.expiresAt) ||
      current.apiUrl !== apiUrl ||
      current.workspace !== workspace
    )
      throw abortAccess();
    if (workspace) {
      const viewer = workspace.viewer;
      if (
        apiUrl !== INSTALLED_WORKSPACE_ORIGIN ||
        !viewer ||
        scope.viewer !== JSON.stringify(deviceListKey(viewer.organizationId, viewer.userId, viewer.sessionId))
      )
        throw abortAccess();
    }
  };
  check();
  const body = SessionArtifactLinkRequest.parse({
    action,
    version: item.version,
    ...(origin ? { origin } : {}),
  });
  if (workspace) {
    const operations = await import("../desktop/artifact-transfer");
    check();
    if (!("readInstalledArtifact" in operations) || typeof operations.readInstalledArtifact !== "function")
      throw abortAccess();
    const result: unknown = await operations.readInstalledArtifact(workspace, scope.id, item, body, lifetime);
    check();
    if (action === "download" && (result === undefined || result === null)) return result;
    if (action === "preview" && typeof result === "string" && new TextEncoder().encode(result).length <= 4096)
      return previewText(result);
    throw abortAccess();
  }
  const service = runtimeHttpUrl(apiUrl);
  if (!service || service.origin !== apiUrl) throw abortAccess();
  const link = SessionArtifactLink.parse(
    await api.post(`${base(scope.id)}/${item.artifactId}/links`, { body, signal: lifetime }),
  );
  check();
  const target = new URL(link.url, service);
  if (target.origin !== service.origin || expired(link.expiresAt)) throw abortAccess();
  const remaining = Math.min(Date.parse(link.expiresAt), Date.parse(item.expiresAt)) - Date.now();
  if (remaining <= 0) throw abortAccess();
  const active = AbortSignal.any([lifetime, AbortSignal.timeout(Math.min(remaining, 60_000))]);
  const response = await fetch(target.href, {
    credentials: "include",
    cache: "no-store",
    redirect: "error",
    referrerPolicy: "no-referrer",
    signal: active,
  });
  const length = response.headers.get("content-length") ?? "";
  const size = Number(length);
  const disposition = response.headers.get("content-disposition") ?? "";
  const type = response.headers.get("content-type")?.toLowerCase();
  const preview = action === "preview";
  if (
    active.aborted ||
    response.status !== 200 ||
    response.url !== target.href ||
    response.redirected ||
    !response.headers.get("cache-control")?.includes("no-store") ||
    !/^(0|[1-9][0-9]{0,6})$/.test(length) ||
    (preview
      ? type !== "text/plain; charset=utf-8" || disposition !== "inline" || size > 4096
      : type !== "application/octet-stream" ||
        !disposition.startsWith("attachment;") ||
        size !== item.sizeBytes)
  ) {
    void response.body?.cancel().catch(() => {});
    throw abortAccess();
  }
  const bytes = await responseBytes(response, size, active);
  try {
    check();
    active.throwIfAborted();
    if (expired(link.expiresAt)) throw abortAccess();
    if (preview) return previewText(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    saveOriginal(bytes, item.filename, active);
  } finally {
    bytes.fill(0);
  }
}

export type ResultTarget =
  | { kind: "ai_origin" }
  | { kind: "channel"; channel: ChannelSummary; root?: Message };
export type ResultReview = {
  item: SessionArtifactItem;
  destination: string;
  confirm: () => Promise<void>;
  cancel: () => void;
};

export function canPostResult(channel: ChannelSummary) {
  return (
    channel.kind === "channel" &&
    !!channel.name &&
    channel.isMember &&
    !channel.archivedAt &&
    (!channel.layout || channel.layout === "text") &&
    channel.viewerCan?.includes("channel.post") === true
  );
}
export function resultRoot(channel: ChannelSummary, root: Message) {
  return (
    root.conversationId === channel.id &&
    root.organizationId === channel.organizationId &&
    !root.deletedAt &&
    root.threadId === null &&
    (root.status === "sent" || root.status === "completed")
  );
}
function checkedTarget(item: SessionArtifactItem, target: ResultTarget) {
  if (target.kind === "ai_origin") {
    if (!item.aiOrigin) return null;
    const { conversationId, messageId, generation } = item.aiOrigin;
    return {
      target: { kind: "ai_origin" as const },
      name: `Original AI chat · ${conversationId}`,
      revision: [messageId, generation],
    };
  }
  const { channel, root } = target;
  if (!canPostResult(channel) || (root && !resultRoot(channel, root))) return null;
  const conversationId = channel.id;
  const name = `#${channel.name} · ${conversationId}`;
  return root
    ? {
        target: { kind: "thread" as const, conversationId, threadRootId: root.id },
        name: `${name} · Thread ${root.id}`,
        revision: [channel.organizationId, root.editedAt],
      }
    : { target: { kind: "channel" as const, conversationId }, name, revision: [channel.organizationId] };
}

/** No file metadata, operation handles or links enter a query key. One view owns
 * every request and revokes the previous projection before starting its replacement. */
export function createSessionArtifacts(scope: WorkSessionScope, userId?: string | null, qc?: QueryClient) {
  let snapshot = empty;
  const receipt = transferReceipt(scope, qc);
  let mounted = false;
  let generation: AbortController | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let consumed: string | undefined;
  // Keep an unanswered operation bound to this reader and exact destination.
  const awaiting = new Map<string, string>();
  const listeners = new Set<() => void>();
  let unwatch: (() => void) | undefined;
  const key = wzKeys.session(scope.id);
  function allowed() {
    if (!qc) return true;
    const query = qc.getQueryState<TranscriptRead>(key);
    return (
      !!query &&
      query.status === "success" &&
      !query.isInvalidated &&
      !query.data?.rightsPending &&
      query.data?.session.id === scope.id &&
      query.data.viewerCan?.includes("work_session.files_view") === true
    );
  }
  const current = () => mounted && !!scope.viewer && scope.current() && !scope.signal.aborted && allowed();
  const live = (signal: AbortSignal) => current() && signal === generation?.signal && !signal.aborted;
  function update(value: ArtifactSnapshot) {
    snapshot = value;
    for (const notify of listeners) notify();
  }
  function discard() {
    clearTimeout(expiry);
    generation?.abort();
    generation = undefined;
    update(empty);
  }
  function close() {
    if (scope.signal.aborted && scope.signal.reason !== "refresh") receipt.clear();
    mounted = false;
    unwatch?.();
    unwatch = undefined;
    scope.signal.removeEventListener("abort", close);
    consumed = undefined;
    awaiting.clear();
    discard();
  }
  const getList = (signal: AbortSignal) =>
    api.get(`${base(scope.id)}?sharing=true`, { schema: SessionArtifactList, signal });
  async function load(notice?: string): Promise<void> {
    discard();
    if (!current()) return;
    generation = new AbortController();
    const { signal } = generation;
    try {
      const { items, sharing: policy } = await getList(signal);
      if (!live(signal)) return;
      const participants: ArtifactPerson[] = [];
      if (enabled(policy) && policy.recipientIds.length) {
        const roster = await api.get(`/api/v1/work-sessions/${scope.id}/visibility`, {
          schema: WorkSessionVisibilityView,
          signal,
        });
        if (!live(signal)) return;
        for (const person of roster.viewers.people)
          if (policy.recipientIds.includes(person.userId))
            participants.push({
              userId: person.userId,
              name: person.name,
              ...(person.userId === userId ? { self: true } : {}),
            });
      }
      const visible = items.filter((item) => !expired(item.expiresAt));
      if (new Set(visible.map((item) => item.artifactId)).size !== visible.length)
        throw Error("Invalid file list");
      if (visible.length) {
        const at = visible.reduce((when, item) => Math.min(when, Date.parse(item.expiresAt)), Infinity);
        expiry = setTimeout(
          () => {
            if (live(signal)) void load();
          },
          Math.max(1, Math.min(at - Date.now(), 2_147_000_000)),
        );
      }
      const pending = receipt.read();
      update({
        status: "ready",
        items: visible,
        participants,
        policy,
        notice,
        busy: pending && transferring,
      });
      if (pending) await follow(signal, pending);
    } catch (error) {
      if (!live(signal)) return;
      if (denied(error)) receipt.clear();
      update({
        ...empty,
        status: denied(error) ? "unavailable" : "failed",
        notice: denied(error) ? unavailable : "Couldn’t load Session files. Try again.",
      });
    }
  }
  const refresh = () => load();
  function onFrame(frame: TopicFrame) {
    if (!current() || frame.topic !== `ws:${scope.id}` || frame.type !== EventTypes.workSessionAccessChanged)
      return;
    const event = WorkSessionAccessChanged.safeParse(frame.data);
    if (event.success && event.data.sessionId === scope.id) void refresh();
  }
  async function follow(
    signal: AbortSignal,
    request: Parameters<typeof checkTransfer>[1],
    submitted?: () => void,
  ): Promise<void> {
    let notice: string;
    try {
      notice = await checkTransfer(scope.id, request, signal, (pending) => {
        if (!live(signal)) return;
        receipt.keep(pending);
        submitted?.();
        submitted = undefined;
        if (snapshot.busy !== transferring) update({ ...snapshot, busy: transferring });
      });
    } catch (error) {
      if (!live(signal)) return;
      const pending = receipt.read();
      if (pending && pending.deadline > Date.now() && !denied(error)) {
        discard();
        update({
          ...empty,
          status: "failed",
          notice: "Couldn’t check the transfer. Retry to check its status.",
        });
        return;
      }
      if ("body" in request && !pending && isApiError(error, 409)) {
        consumed = undefined;
        return load(reviewAgain);
      }
      notice = denied(error) ? changed : uncertain;
    }
    if (!live(signal)) return;
    submitted?.();
    receipt.clear();
    await load(notice);
  }
  async function publish(
    file: ArtifactFile,
    checkoutGeneration: string,
    recipientIds: string[],
    submitted?: () => void,
  ) {
    const signal = generation?.signal;
    const { policy, participants } = snapshot;
    if (
      !signal ||
      !live(signal) ||
      snapshot.busy ||
      snapshot.status !== "ready" ||
      !enabled(policy) ||
      policy.checkoutGeneration !== checkoutGeneration ||
      expired(file.expiresAt) ||
      !sessionArtifactContentType(file.path) ||
      consumed === file.handle ||
      !recipientIds.every((id) => participants.some((p) => p.userId === id))
    )
      return;
    const request = SessionArtifactPublishRequest.safeParse({
      operationId: crypto.randomUUID(),
      policyRevision: policy.policyRevision,
      selection: { checkoutGeneration, handle: file.handle },
      recipientIds,
    });
    if (!request.success) return;
    consumed = file.handle;
    update({ ...snapshot, busy: "Checking this selection and its recipients…", notice: undefined });
    try {
      // The original review cannot silently accept changed retention or a replacement checkout.
      const { sharing: now } = await getList(signal);
      if (!live(signal)) return;
      if (
        !enabled(now) ||
        now.policyRevision !== policy.policyRevision ||
        now.mode !== policy.mode ||
        now.retentionDays !== policy.retentionDays ||
        now.checkoutGeneration !== checkoutGeneration ||
        expired(file.expiresAt) ||
        !recipientIds.every((id) => now.recipientIds.includes(id))
      ) {
        consumed = undefined;
        return load(changed);
      }
      await follow(
        signal,
        {
          body: request.data,
          deadline: Math.min(Date.now() + 120_000, Date.parse(file.expiresAt)),
        },
        submitted,
      );
    } catch (error) {
      if (live(signal)) {
        submitted?.();
        await load(denied(error) ? changed : uncertain);
      }
    }
  }
  const change: ArtifactChange = async (item, recipientId, action) => {
    const signal = generation?.signal;
    if (
      !signal ||
      !live(signal) ||
      snapshot.status !== "ready" ||
      snapshot.busy ||
      recipientId === userId ||
      !snapshot.items.includes(item) ||
      !item.canShare ||
      expired(item.expiresAt)
    )
      return;
    const previous = item.shares?.find((share) => share.recipientId === recipientId);
    const revoke = action === "revoke";
    if (
      revoke
        ? previous?.state !== "active"
        : previous?.state === "active" || !snapshot.participants.some((p) => p.userId === recipientId)
    )
      return;
    const revision = {
      version: item.version,
      shareId: previous?.shareId ?? null,
      expectedGeneration: previous?.generation ?? 0,
    };
    const path = `${base(scope.id)}/${item.artifactId}/shares`;
    update({ ...snapshot, busy: "Updating file access…", notice: undefined });
    try {
      const result = SessionArtifactShare.parse(
        revoke
          ? await api.del(path, { body: SessionArtifactRevokeRequest.parse(revision), signal })
          : await api.post(path, {
              body: SessionArtifactGrantRequest.parse({ ...revision, recipientId }),
              signal,
            }),
      );
      if (!live(signal)) return;
      const matches =
        result.recipientId === recipientId &&
        (revoke
          ? result.state === "revoked" &&
            result.shareId === revision.shareId &&
            result.generation === revision.expectedGeneration
          : result.state === "active" &&
            result.generation === revision.expectedGeneration + 1 &&
            result.shareId !== revision.shareId);
      await load(matches ? (revoke ? "Access revoked." : "Access granted.") : changed);
    } catch (error) {
      if (live(signal))
        await load(
          isApiError(error, 409) || denied(error)
            ? changed
            : "Couldn’t confirm this change. Check the current access list.",
        );
    }
  };
  async function access(item: SessionArtifactItem, action: SessionArtifactLinkRequest["action"]) {
    const signal = generation?.signal;
    if (
      !signal ||
      !live(signal) ||
      snapshot.busy ||
      snapshot.status !== "ready" ||
      !snapshot.items.includes(item) ||
      expired(item.expiresAt) ||
      (action === "download" && !item.canDownload)
    )
      return;
    update({
      ...snapshot,
      preview: action === "download" ? snapshot.preview : undefined,
      notice: undefined,
      busy: action === "preview" ? "Checking preview access…" : "Checking download access…",
    });
    try {
      const text = await readSessionArtifact(scope, item, action, signal);
      if (!live(signal)) return;
      if (text === null) {
        update({ ...snapshot, busy: undefined });
        return;
      }
      update({
        ...snapshot,
        busy: undefined,
        ...(text === undefined
          ? { notice: "Download started.", preview: undefined }
          : { preview: { item, text } }),
      });
    } catch (error) {
      if (!live(signal)) return;
      discard();
      const lost = denied(error);
      update({
        ...empty,
        status: lost ? "unavailable" : "failed",
        notice: lost ? unavailable : "Couldn’t open this file. Refresh the list and try again.",
      });
    }
  }

  function reviewResult(item: SessionArtifactItem, target: ResultTarget): ResultReview | null {
    snapshot.review?.cancel();
    const signal = generation?.signal;
    const version = item.version;
    const currentItem = () =>
      !!signal &&
      live(signal) &&
      snapshot.status === "ready" &&
      !snapshot.busy &&
      snapshot.items.includes(item) &&
      item.canShare &&
      item.resultPosted === false &&
      item.version === version &&
      !expired(item.expiresAt);
    if (!signal || !currentItem()) return null;
    const checked = checkedTarget(item, target);
    if (!checked) return null;
    const destination = checked.target;
    const binding = JSON.stringify([scope.id, item.artifactId, version, destination]);
    const body = PostArtifactResultRequest.safeParse({
      operationId: awaiting.get(binding) ?? crypto.randomUUID(),
      expectedArtifactVersion: version,
      destination,
    });
    if (!body.success) return null;
    const cancel = () => {
      if (snapshot.review === ticket) update({ ...snapshot, review: undefined });
    };
    const confirm = async () => {
      if (
        snapshot.review !== ticket ||
        !currentItem() ||
        JSON.stringify(checkedTarget(item, target)) !== JSON.stringify(checked)
      )
        return;
      cancel();
      update({ ...snapshot, busy: "Checking the file and destination…", notice: undefined });
      try {
        const fresh = (await getList(signal)).items.find(
          (row) => row.artifactId === item.artifactId && row.version === version,
        );
        if (!live(signal)) return;
        if (!fresh?.canShare || expired(fresh.expiresAt) || fresh.filename !== item.filename)
          return load(changed);
        if (fresh.resultPosted !== false) {
          awaiting.delete(binding);
          return load(fresh.resultPosted ? alreadyPosted : changed);
        }
        let next: ResultTarget = { kind: "ai_origin" };
        if (destination.kind !== "ai_origin") {
          const channel = await api.get(`/api/v1/channels/${destination.conversationId}`, {
            schema: ChannelSummary,
            signal,
          });
          if (!live(signal)) return;
          if (!canPostResult(channel) || channel.id !== destination.conversationId) return load(changed);
          next = { kind: "channel", channel };
          if (destination.kind === "thread") {
            const { root } = await api.get(`/api/v1/messages/${destination.threadRootId}/thread`, {
              schema: ThreadResponse,
              signal,
            });
            if (!live(signal)) return;
            next.root = root;
          }
        }
        if (
          JSON.stringify(checkedTarget(fresh, next)) !== JSON.stringify(checked) ||
          expired(fresh.expiresAt)
        )
          return load(changed);
        awaiting.set(binding, body.data.operationId);
        const result = await api.post(`${base(scope.id)}/${item.artifactId}/result`, {
          body: body.data,
          signal,
        });
        PostArtifactResultResponse.parse(result);
        awaiting.delete(binding);
        if (live(signal)) await load("Result posted. File permissions are unchanged.");
      } catch (error) {
        if (!live(signal)) return;
        const refused = denied(error) || isApiError(error, 409);
        if (refused) awaiting.delete(binding);
        await load(
          refused ? changed : "Couldn’t confirm the post. Review the same destination to retry safely.",
        );
        if (
          current() &&
          snapshot.items.some(
            (row) =>
              row.artifactId === item.artifactId &&
              row.version === version &&
              row.canShare &&
              row.resultPosted,
          )
        ) {
          awaiting.delete(binding);
          update({ ...snapshot, notice: alreadyPosted });
        }
      }
    };
    const ticket = { item, destination: checked.name, cancel, confirm };
    update({ ...snapshot, review: ticket });
    return ticket;
  }

  function hide() {
    if (current() && snapshot.preview) update({ ...snapshot, preview: undefined });
  }
  return {
    open() {
      if (scope.signal.aborted || !scope.current() || !scope.viewer) return close;
      mounted = true;
      scope.signal.addEventListener("abort", close, { once: true });
      let authorized = allowed();
      unwatch = qc?.getQueryCache().subscribe(({ query }) => {
        if (query.queryKey.length !== key.length || !key.every((part, i) => query.queryKey[i] === part))
          return;
        const next = allowed();
        const detail = qc?.getQueryState<TranscriptRead>(key);
        if (
          !next &&
          detail &&
          !detail.data?.rightsPending &&
          !detail.isInvalidated &&
          (detail.status === "success" || denied(detail.error))
        )
          receipt.clear();
        if (next === authorized) return;
        authorized = next;
        if (next) void refresh();
        else discard();
      });
      void refresh();
      return close;
    },
    read: () => (current() ? snapshot : empty),
    subscribe: (notify: () => void) => {
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
      };
    },
    onFrame,
    revoke() {
      receipt.clear();
      close();
    },
    access,
    hide,
    close,
    refresh,
    publish,
    reviewResult,
    change,
  };
}

export function useSessionArtifacts(scope: WorkSessionScope, userId: string | null) {
  const qc = useQueryClient();
  const store = useMemo(() => createSessionArtifacts(scope, userId, qc), [scope, userId, qc]);
  useLayoutEffect(() => store.open(), [store]);
  const view = useSyncExternalStore(store.subscribe, store.read, () => empty);
  useTopic(`ws:${scope.id}`, store.onFrame, undefined, store.refresh, { onRevoked: store.revoke });
  return {
    view,
    refresh: store.refresh,
    publish: store.publish,
    reviewResult: store.reviewResult,
    change: store.change,
    access: store.access,
    hide: store.hide,
  };
}
