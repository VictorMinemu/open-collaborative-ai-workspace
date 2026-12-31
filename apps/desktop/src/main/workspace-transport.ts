import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  AccessTokenClaims,
  ApiError,
  AppOpened,
  AssignPreview,
  AssignWorkSessionResult,
  AudiencePeople,
  AuthCapabilities,
  ClientFrame,
  CreatePromptRequest,
  CreateWorkProjectRequest,
  CreateWorkSessionRequest,
  CreateWorkSessionResult,
  canonicalFileName,
  canonicalPromptBody,
  EphemeralTypes,
  Id,
  IssueWorkHostGrant,
  LIVE_LOST_CLOSE,
  LiveClientFrame,
  LiveServerFrame,
  LocalEditorOperation,
  LocalSessionEditorResult,
  MeResponse,
  MiniAppMount,
  MiniAppMountRef,
  MiniAppMountRequest,
  MiniAppRenewed,
  MiniAppRpc,
  MiniAppRpcReply,
  type MiniAppScope,
  miniAppLimits,
  Ok,
  OWN_PAIRING_ROUTE,
  OwnPairingRequest,
  INSTALLED_WORKSPACE_ORIGIN as origin,
  PERSONAL_EXPORT_LIMITS,
  PersonalExportRequest,
  PostArtifactResultResponse,
  PRIVATE_CONFIRMATION_HEADER,
  PROMPT_ORIGIN_HEADER,
  PROMPT_ORIGIN_ROUTE,
  PROMPT_ORIGIN_TTL_MS,
  PreviewTokenResponse,
  PromptOriginChallenge,
  PromptOriginReceiptFrame,
  PromptOriginRequest,
  PromptOriginTarget,
  parseTopic,
  ResolveApprovalRequest,
  SESSION_FILE_LOOKUP_LIMITS,
  ServerFrame,
  SessionArtifactGrantRequest,
  SessionArtifactList,
  SessionArtifactRevokeRequest,
  SessionArtifactShare,
  SessionArtifactTransferStatus,
  SetupStatusResponse,
  STEER_REFUSAL_TEXT,
  StartFromReview,
  SteerRefusal,
  sameAppScope,
  topic,
  UpdateWorkSessionVisibilityRequest,
  UpdateWorkSessionVisibilityResult,
  WORKSPACE_LIVE_FRAME_BYTES,
  WORKSPACE_LIVE_MAX,
  WorkAdmissionStatus,
  WorkApproval,
  WorkHistoryPage,
  WorkHostGrant,
  WorkHostGrantList,
  WorkLaunchAction,
  WorkLaunchOpen,
  WorkLaunchRefresh,
  WorkLaunchReview,
  type WorkLaunchReviewRef,
  WorkLaunchReviewRequest,
  WorkLaunchStatus,
  WorkLiveClientFrame,
  WorkProjectCreation,
  WorkProjectCreationRequest,
  WorkProjectCreationTargets,
  WorkProjectDetail,
  WorkPrompt,
  WorkSession,
  WorkSessionEditorChallenge,
  WorkSessionEditorRequest,
  WorkSessionFileLookupRequest,
  WorkSessionFileLookupResult,
  WorkSessionFollow,
  WorkSessionVisibilityView,
  type WorkspaceLiveTarget,
  type WorkspaceReply,
  WorkspaceRequest,
  WorkspaceSocketCommand,
  type WorkspaceSocketEvent,
  WorkspaceTransferRequest,
  type WorkspaceViewer,
  WorkTerminalClientFrame,
  WorkTerminalServerFrame,
  WorkTranscriptPage,
  WS_AUTH_PROTOCOL_PREFIX,
  WS_PROTOCOL,
  workspaceLivePath,
  workspaceOperation,
  workspaceViewerKey,
} from "@ocw/contracts";
import { FolderDesktopIdentity } from "@ocw/contracts/folder-native";
import { type IpcMainInvokeEvent, net, type Session, type WebContents } from "electron";
import { z } from "zod";
import { WorkspaceChannels as WORKSPACE_IPC } from "../shared/channels";
import { WorkspaceEditorInput } from "../shared/ipc";
import { deriveApiUrl, normalizeServerUrl } from "../shared/urls";
import { requestDesktopEditor } from "./control-client";
import { LocalRuntimeUnavailable, localRuntimeReply } from "./runtime-unavailable";
import {
  SESSION_COOKIE_VALUE,
  type StoredWorkspaceSession,
  type WorkspaceSessionPersistence,
} from "./workspace-session-store";
import { privateArtifactReply, workspaceTransfers } from "./workspace-transfer";

// Main-process handles only. Detached windows borrow the current network
// session, never its authority to sign in, sign out or clear the parent jar.
export interface WorkspaceAttachment {
  api: string;
  server: string;
  viewer: WorkspaceViewer;
  session: Session;
  pending: Set<Pending>;
  valid(): boolean;
}
/** Main-only identity projection. Null means a known unpaired installation.
 * Unavailable or conflicting protected storage must throw instead. */
export type WorkspacePromptSource = (
  api: string,
  viewer: WorkspaceViewer,
) => {
  deviceId: string;
  generation: number;
  current(): boolean;
  confirm(challenge: PromptOriginChallenge, signal: AbortSignal): Promise<PromptOriginReceiptFrame>;
} | null;
type EditorBinding = {
  contents: WebContents;
  source: Parameters<typeof requestDesktopEditor>[0];
  socketPath: string;
  owner: Parameters<typeof requestDesktopEditor>[3];
  /** The primary handler rechecks the active route, selection and supervised pairing. */
  current(): boolean;
};
export type WorkspaceEditorSource = (api: string, viewer: WorkspaceViewer) => EditorBinding | null;

interface WorkspaceOptions {
  api?: string;
  promptOrigin?: WorkspacePromptSource;
  attachment?: WorkspaceAttachment;
  invalidate?(): void;
  authenticated?(): void;
  live?(): boolean;
  server: string;
  contents: WebContents;
  renderer: Session;
  defaultSession: Session;
  network(): Session;
  approveViewer?(correlation: string | undefined, valid: () => boolean): Promise<string | null>;
  approvePreview?(grant: PreviewTokenResponse, valid: () => boolean): Promise<boolean>;
  approveApp?(url: string, valid: () => boolean): boolean;
  chooseSave?(name: string): Promise<string | undefined>;
  connect?(url: string, options: Electron.WebSocketOptions): NativeSocket;
  /** ADR-0138: the main window's sealed sign-in. Ignored whenever `attachment` is set. */
  persist?: WorkspaceSessionPersistence;
}

const APP_OPEN = /^\/api\/v1\/apps\/[0-9a-f-]{36}\/open$/i;
const maxReply = 64 * 1024;
const guestLimit = 8;
const memberLimit = 32;
// The shell can mount many reads before the realtime provider runs. Reserve
// room for a live identity check and the single, sequential socket handshake
// so a full query queue never looks like an expired session.
const memberReadLimit = memberLimit - 2;
const memberIdentityLimit = memberLimit - 1;
const login = `${origin}/login`;
const denied = (status: number): WorkspaceReply => ({ status, data: null });
const accepted = z.object({ redirect: z.literal(false).optional() });
const replies = {
  "/api/auth/token": z.object({ token: z.string().max(8192) }),
  "/api/v1/me": MeResponse,
  "/api/v1/setup/status": SetupStatusResponse,
  "/api/v1/auth/capabilities": AuthCapabilities,
  "/api/v1/password-reset/request": Ok,
  "/api/auth/sign-in/email": accepted,
  "/api/auth/sign-out": accepted,
} as const;

/** The net session never belongs to a WebContents. Only a live operation can cause it to send bytes. */
interface Pending {
  method: string;
  url: string;
  active(): boolean;
}
interface Lease {
  session: Session;
  cancel: AbortController;
  pending: Set<Pending>;
  switching: boolean;
  viewer?: WorkspaceViewer;
  transfers?: ReturnType<typeof workspaceTransfers>;
  mounts: Map<string, MountBinding>;
  launches: Map<string, LaunchBinding>;
  cards: Map<string, CardBinding>;
  implicitOperations: Map<string, { id: string; pending: boolean }>;
  /** ADR-0138: the stored sign-in restore for a fresh main jar, or null when this jar never tries it. */
  restore: Promise<void> | null;
}

function protect(network: Session, pending: Set<Pending>) {
  const allowed = (req: { method: string; url: string }) => {
    for (const permit of pending)
      if (req.method === permit.method && req.url === permit.url && permit.active()) return true;
    return false;
  };
  network.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
  network.setPermissionCheckHandler(() => false);
  network.webRequest.onBeforeRequest((req, reply) => reply({ cancel: !allowed(req) }));
  // Pin the origin only at the wire boundary. Electron 44 treats an Origin in
  // Session.fetch's RequestInit as the browser initiator. That can create an
  // unapproved preflight before this exact operation and change cookie scope.
  // The API rejects the installed marker without this exact Origin.
  network.webRequest.onBeforeSendHeaders((req, reply) => {
    if (!allowed(req)) return reply({ cancel: true });
    const headers = { ...req.requestHeaders };
    for (const name of Object.keys(headers)) {
      if (["origin", "referer", "authorization"].includes(name.toLowerCase())) delete headers[name];
    }
    reply({ requestHeaders: { ...headers, Origin: origin } });
  });
  network.webRequest.onHeadersReceived((req, reply) => {
    reply({ cancel: !allowed(req) || (req.statusCode >= 300 && req.statusCode < 400) });
  });
}

async function readJson(res: Response, active: () => boolean, limit = maxReply): Promise<unknown> {
  if (
    !/^application\/json(?:\s*;|$)/i.test(res.headers.get("content-type") ?? "") ||
    Number(res.headers.get("content-length")) > limit ||
    !res.body
  )
    throw new Error("Invalid reply");
  const reader = res.body.getReader();
  const bytes = new Uint8Array(limit);
  let size = 0;
  try {
    while (active()) {
      const chunk = await reader.read();
      if (!active()) break;
      if (chunk.done)
        return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)));
      if (size + chunk.value.length > limit) break;
      bytes.set(chunk.value, size);
      size += chunk.value.length;
    }
    throw new Error("Reply refused");
  } finally {
    void reader.cancel().catch(() => {});
  }
}

/** ADR-0116: the same bounds as a member reply. Equal to the API's global body limit. */
const genericBytes = 2 * 1024 * 1024;
/**
 * ADR-0116: a generic member call waits as long as the API's own longest member-route budget (dictation's engine
 * budget is 120 s; meeting minutes read the transcript for up to 30 s, then run a 60 s model call). The web client has
 * no cap at all; main keeps one so a stuck socket still ends, and the lease still cancels it at once. The reviewed
 * typed operations keep their 15 s.
 */
export const GENERIC_TIMEOUT_MS = 120_000;
const errorBytes = 16 * 1024;

/** A generic member reply: no schema, an empty body is null, anything else must be bounded JSON. */
async function readGeneric(res: Response, active: () => boolean): Promise<unknown> {
  if (!res.body || res.headers.get("content-length") === "0") {
    void res.body?.cancel().catch(() => {});
    return null;
  }
  const reader = res.body.getReader();
  const bytes = new Uint8Array(genericBytes);
  let size = 0;
  try {
    while (active()) {
      const chunk = await reader.read();
      if (!active()) break;
      if (chunk.done) {
        if (!size) return null;
        if (!/^application\/json(?:\s*;|$)/i.test(res.headers.get("content-type") ?? ""))
          throw new Error("Invalid reply");
        return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)));
      }
      if (size + chunk.value.length > genericBytes) break;
      bytes.set(chunk.value, size);
      size += chunk.value.length;
    }
    throw new Error("Reply refused");
  } finally {
    void reader.cancel().catch(() => {});
  }
}

/**
 * The status of a refused reply. The API explains every error in JSON, so a page of another type comes from a proxy
 * that has no API behind it now (Traefik answers a plain 404 during a deploy): unavailable, never "not found".
 */
const refusedStatus = (res: Response) => {
  const type = res.headers.get("content-type");
  return res.status === 404 && type && !/^application\/(?:[\w.-]+\+)?json(?:\s*;|$)/i.test(type)
    ? 502
    : res.status;
};

/** Only the standard error fields of the member's own request cross IPC, the same ones the web shows. */
async function forwardedError(res: Response, active: () => boolean): Promise<WorkspaceReply> {
  const status = refusedStatus(res);
  try {
    const raw = await readJson(res, active, errorBytes);
    const parsed = ApiError.safeParse(raw);
    if (!active()) return denied(403);
    if (!parsed.success) return denied(status);
    const { code, message, details } = parsed.data.error;
    const denialId = (raw as { error: { denialId?: unknown } }).error.denialId;
    return {
      status: res.status,
      data: {
        error: {
          code,
          message,
          ...(details !== undefined ? { details } : {}),
          ...(typeof denialId === "string" ? { denialId } : {}),
        },
      },
    };
  } catch {
    return active() ? denied(status) : denied(403);
  }
}

// Only the primary lease stores operation bindings. The task, quotation,
// audience and card fields never go into this cache or into diagnostics.
interface LaunchBinding {
  ref: string;
  paired: string;
  expires: number;
  projectId: string;
  deviceId: string;
  runtime: string;
  requiresHostConsent: boolean;
  sessionId?: string;
  requestId?: string;
}
type CardBinding = { messageId: string; ready?: { ref: string; sessionId: string } };

function retain<T>(entries: Map<string, T>, id: string, value: T) {
  if (!entries.has(id) && entries.size >= 128) entries.delete(entries.keys().next().value!);
  entries.set(id, value);
}
function reviewKey({ operationId, reviewId, revision, fingerprint }: WorkLaunchReviewRef) {
  return digest(canonicalPromptBody({ operationId, reviewId, revision, fingerprint }));
}
function rememberReview(lease: Lease, body: unknown, data: unknown, paired: string) {
  const input = WorkLaunchReviewRequest.parse(body);
  const review = WorkLaunchReview.parse(data);
  const prior = input.previousReview && lease.launches.get(input.previousReview.operationId);
  const expires = Date.parse(review.expiresAt);
  const readers = new Set([...review.readers, ...review.omitted].map((r) => r.userId));
  if (
    expires <= Date.now() ||
    expires > Date.now() + 600_000 ||
    review.operationId !== input.operationId ||
    canonicalPromptBody(input.source) !== canonicalPromptBody(review.source) ||
    review.deviceId !== input.deviceId ||
    review.projectId !== input.projectId ||
    review.runtime !== input.runtime ||
    review.task !== input.task ||
    Object.entries(input.settings).some(
      ([key, value]) => value !== undefined && value !== review.settings[key as keyof typeof review.settings],
    ) ||
    (input.summary !== undefined && input.summary !== review.summary) ||
    readers.size !== review.readers.length + review.omitted.length ||
    review.attribution.some(({ author }) => author.kind === "user" && !readers.has(author.userId)) ||
    input.readerIds.length !== review.readers.length ||
    review.readers.some(
      (r) => !input.readerIds.includes(r.userId) || r.creator !== (r.userId === lease.viewer?.userId),
    ) ||
    (input.previousReview &&
      (!prior || expires > prior.expires || review.reviewId === input.previousReview.reviewId))
  )
    return false;
  const ref = reviewKey(review);
  const existing = lease.launches.get(review.operationId);
  if (existing && (existing.ref !== ref || existing.paired !== paired)) return false;
  if (input.previousReview) lease.launches.delete(input.previousReview.operationId);
  retain(
    lease.launches,
    review.operationId,
    existing ?? {
      ref,
      paired,
      expires,
      projectId: review.projectId,
      deviceId: review.deviceId,
      runtime: review.runtime,
      requiresHostConsent: review.requiresHostConsent,
    },
  );
  return true;
}

function matchesReservation(binding: LaunchBinding, reply: { sessionId: string; requestId: string }) {
  if (
    (binding.sessionId && binding.sessionId !== reply.sessionId) ||
    (binding.requestId && binding.requestId !== reply.requestId)
  )
    return false;
  binding.sessionId = reply.sessionId;
  binding.requestId = reply.requestId;
  return true;
}

const installedStart = z.union([CreateWorkSessionRequest.options[0].strict(), StartFromReview]);
const reviewPath = "/api/v1/work-sessions/launch-review";

/** Validate HTTP meaning before the existing IPC success normalization. The main process
 * already checked the exact method, UUID segments, sender, input and member binding. */
function matchesAdmission(
  lease: Lease,
  kind: NonNullable<NonNullable<ReturnType<typeof workspaceOperation>>["admission"]>,
  status: number,
  path: string,
  body: unknown,
  data: unknown,
) {
  if (kind === "start") {
    const input = installedStart.parse(body);
    const result = CreateWorkSessionResult.parse(data);
    if (input.origin) {
      const known = lease.launches.get(input.operationId!);
      if (!known || known.ref !== reviewKey(input.origin)) return false;
      if ("requestId" in result)
        return status === 202 && known.requiresHostConsent && matchesReservation(known, result);
      if (
        status !== 200 ||
        result.createdBy !== lease.viewer?.userId ||
        result.worktree ||
        result.projectId !== known.projectId ||
        result.deviceId !== known.deviceId ||
        result.runtime !== known.runtime ||
        (known.sessionId && result.id !== known.sessionId)
      )
        return false;
      known.sessionId = result.id;
      return true;
    }
    if ("requestId" in result) return status === 202;
    return (
      status === 200 &&
      result.projectId === input.projectId &&
      (!input.deviceId || input.deviceId === result.deviceId) &&
      result.runtime === input.runtime
    );
  }
  if (status !== 200) return false;
  if (kind === "ordinary") {
    if (!path.startsWith("/api/v1/work-admissions/by-operation/")) return true;
    const operationId = path.split("/")[5]!;
    const launch = lease.launches.get(operationId);
    const receipt = WorkLaunchStatus.parse(data);
    if ("requestId" in receipt) return !launch || matchesReservation(launch, receipt);
    if (receipt.operationId !== operationId) return false;
    // A reload has no review binding. A read can recover the ID but never authorize a POST.
    if (launch) {
      if (
        launch.requiresHostConsent ||
        launch.requestId ||
        (launch.sessionId && launch.sessionId !== receipt.activeSessionId)
      )
        return false;
      launch.sessionId = receipt.activeSessionId;
    }
    return true;
  }
  const id = path.split("/")[4];
  if (kind === "request") {
    const status = WorkAdmissionStatus.parse(data);
    const launch = [...lease.launches.values()].find((entry) => entry.requestId === id);
    return status.requestId === id && (!launch || matchesReservation(launch, status));
  }
  if (kind === "permissions") {
    const list = WorkHostGrantList.parse(data);
    return list.grants.every((grant) => grant.deviceId === id && grant.keyGeneration === list.keyGeneration);
  }
  const issued = WorkHostGrant.parse(data);
  const requested = IssueWorkHostGrant.parse(body);
  return (
    issued.deviceId === id &&
    issued.keyGeneration === requested.keyGeneration &&
    issued.runtime === requested.runtime &&
    issued.maxMode === requested.maxMode &&
    issued.scope.projectId === requested.scope.projectId &&
    issued.scope.kind === requested.scope.kind &&
    (issued.scope.kind === "project" ||
      (requested.scope.kind === "team" && issued.scope.teamId === requested.scope.teamId))
  );
}

/** Conflicts cross the bridge as a known code and local text only. */
async function promptConflict(res: Response, active: () => boolean): Promise<WorkspaceReply> {
  try {
    const { error } = z
      .object({ error: z.object({ code: z.string() }) })
      .parse(await readJson(res, active, 4096));
    if (!active()) return denied(403);
    const steer = SteerRefusal.safeParse(error.code);
    const message = steer.success
      ? STEER_REFUSAL_TEXT[steer.data]
      : error.code === "refresh_required"
        ? "Refresh the session before sending this action."
        : error.code === "queue_conflict" || error.code === "turn_changed"
          ? "The queue changed. Review it and try again."
          : null;
    if (message) return { status: 409, data: { error: { code: error.code, message } } };
  } catch {
    /* An unreadable conflict is still a refused write. */
  }
  return denied(active() ? 409 : 403);
}

async function exchange(
  lease: Lease,
  api: string,
  call: WorkspaceRequest | { method: "GET"; path: "/api/auth/token" },
  valid: () => boolean,
  bounded?: { signal: AbortSignal; offline?(): void },
  confirmed?: { challengeId: string; signal: AbortSignal },
): Promise<WorkspaceReply> {
  const operation = workspaceOperation(call.method, call.path);
  const generic = !!operation?.generic;
  const signal = AbortSignal.any([
    lease.cancel.signal,
    AbortSignal.timeout(bounded ? 5000 : generic ? GENERIC_TIMEOUT_MS : 15000),
    ...(bounded ? [bounded.signal] : []),
    ...(confirmed ? [confirmed.signal] : []),
  ]);
  const active = () => !signal.aborted && valid();
  const permit = { url: api + call.path, method: call.method, active };
  lease.pending.add(permit);
  try {
    if (!active()) return denied(403);
    // A generic path must reach exactly the pinned API origin with the exact path and query, unnormalized.
    if (generic) {
      const target = URL.canParse(permit.url) ? new URL(permit.url) : null;
      if (operation?.raw || target?.origin !== api || target.pathname + target.search !== call.path)
        return denied(400);
    }
    const body = "body" in call && call.body !== undefined ? JSON.stringify(call.body) : undefined;
    const confirmation = "confirmation" in call ? call.confirmation : undefined;
    const limit = generic
      ? genericBytes
      : operation?.body === PersonalExportRequest
        ? PERSONAL_EXPORT_LIMITS.items * 80 + 1024
        : operation?.reply === WorkLaunchReview
          ? 262144
          : operation?.scope === "member"
            ? 131072
            : 4096;
    const artifact =
      operation?.reply === SessionArtifactList ||
      operation?.reply === SessionArtifactTransferStatus ||
      operation?.reply === SessionArtifactShare ||
      operation?.reply === PostArtifactResultResponse;
    const bodyLimit = artifact ? (operation?.reply === SessionArtifactTransferStatus ? 16384 : 1024) : limit;
    if (body !== undefined && Buffer.byteLength(body) > bodyLimit) return denied(400);
    const res = await lease.session
      .fetch(permit.url, {
        method: call.method,
        headers: {
          // No caller-supplied Origin. The session's send hook sets it above.
          "x-ocw-workspace": "installed",
          "x-ocw-client": "desktop",
          ...(confirmed ? { [PROMPT_ORIGIN_HEADER]: confirmed.challengeId } : {}),
          ...("viewer" in call && call.viewer ? { "x-ocw-viewer": workspaceViewerKey(call.viewer) } : {}),
          ...(confirmation !== undefined ? { [PRIVATE_CONFIRMATION_HEADER]: confirmation } : {}),
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body } : {}),
        credentials: operation?.scope === "public" ? "omit" : "include",
        redirect: "error",
        cache: "no-store",
        referrerPolicy: "no-referrer",
        signal,
      })
      .catch((error: unknown) => {
        if (bounded?.offline && valid() && !bounded.signal.aborted) bounded.offline();
        throw error;
      });
    if (
      active() &&
      res.status === 409 &&
      !res.redirected &&
      (!res.url || res.url === permit.url) &&
      operation?.scope === "member" &&
      call.method !== "GET" &&
      call.path.startsWith("/api/v1/work-sessions/") &&
      call.path.includes("/prompts")
    )
      return await promptConflict(res, active);
    const exact = !res.redirected && (!res.url || res.url === permit.url);
    // ADR-0116: ordinary member requests answer with the API's own error. Primary and transfer ones keep null.
    if (
      active() &&
      exact &&
      res.status >= 400 &&
      operation?.scope === "member" &&
      !operation.primary &&
      !operation.transfer
    )
      return await forwardedError(res, active);
    if (generic && active() && exact && res.status === 204) {
      void res.body?.cancel().catch(() => {});
      return { status: 204, data: null };
    }
    if (
      !active() ||
      res.redirected ||
      (res.url && res.url !== permit.url) ||
      (res.status !== 200 && !(operation && (res.status === 201 || res.status === 202)))
    ) {
      void res.body?.cancel().catch(() => {});
      if (!active()) return denied(403);
      return denied(
        !res.redirected && (!res.url || res.url === permit.url) && res.status >= 400
          ? refusedStatus(res)
          : 502,
      );
    }
    if (
      operation?.primary &&
      call.path.startsWith("/api/v1/me/exports") &&
      (!privateArtifactReply(res) || res.status !== (operation.body === PersonalExportRequest ? 202 : 200))
    ) {
      void res.body?.cancel().catch(() => {});
      return denied(502);
    }
    if (generic) {
      const data = await readGeneric(res, active);
      return active() ? { status: res.status, data } : denied(403);
    }
    const cap =
      operation?.reply === WorkSessionFileLookupResult
        ? SESSION_FILE_LOOKUP_LIMITS.maxBytes
        : operation?.scope === "member"
          ? 2 * 1024 * 1024
          : maxReply;
    const raw = await readJson(res, active, cap);
    if (!active()) return denied(403);
    const parsed = (operation?.reply ?? replies[call.path as keyof typeof replies]).parse(raw);
    if (operation?.reply === WorkHistoryPage || operation?.reply === WorkTranscriptPage) {
      const search = operation.reply === WorkHistoryPage;
      const page = search ? WorkHistoryPage.parse(parsed) : WorkTranscriptPage.parse(parsed);
      const limit = Number(new URL(permit.url).searchParams.get("limit") ?? (search ? 20 : 30));
      if (
        res.status !== 200 ||
        page.items.length > limit ||
        ("sessionId" in page && page.sessionId !== call.path.split("/")[4])
      )
        return denied(502);
    }
    if (operation?.reply === WorkSessionFileLookupResult) {
      const lookup = WorkSessionFileLookupRequest.parse("body" in call ? call.body : undefined);
      const { files, truncated } = WorkSessionFileLookupResult.parse(parsed);
      const now = Date.now();
      if (
        res.status !== 200 ||
        files.some(
          (file) =>
            Date.parse(file.expiresAt) <= now ||
            Date.parse(file.expiresAt) > now + SESSION_FILE_LOOKUP_LIMITS.selectionMs,
        )
      )
        return denied(502);
      if (lookup.kind === "validate") {
        if (truncated || files.length !== 1 || files[0]?.handle !== lookup.handle) return denied(502);
      } else if (
        files.some((file) => !canonicalFileName(file.path).startsWith(canonicalFileName(lookup.prefix)))
      )
        return denied(502);
    }
    // Check operation-specific success and identities before normalizing IPC
    // responses. A grant replaces a revoked row, a revoke retires that exact row.
    if (artifact && !privateArtifactReply(res)) return denied(502);
    if (operation?.reply === SessionArtifactTransferStatus) {
      const receipt = SessionArtifactTransferStatus.parse(parsed);
      if (
        call.method === "GET"
          ? res.status !== 200 || receipt.transferId !== call.path.split("/")[7]
          : res.status !== (receipt.status === "pending" ? 202 : 200)
      )
        return denied(502);
    } else if ((artifact || operation?.reply === WorkSessionVisibilityView) && res.status !== 200)
      return denied(502);
    if (operation?.reply === SessionArtifactList) {
      const { items, sharing } = SessionArtifactList.parse(parsed);
      if (
        new Set(items.map((entry) => entry.artifactId)).size !== items.length ||
        (sharing && !call.path.endsWith("?sharing=true"))
      )
        return denied(502);
    }
    if (operation?.reply === SessionArtifactShare) {
      const share = SessionArtifactShare.parse(parsed);
      const change = "body" in call ? call.body : undefined;
      if (call.method === "POST") {
        const grant = SessionArtifactGrantRequest.parse(change);
        if (
          share.recipientId !== grant.recipientId ||
          share.state !== "active" ||
          share.shareId === grant.shareId ||
          share.generation !== grant.expectedGeneration + 1
        )
          return denied(502);
      } else {
        const revoke = SessionArtifactRevokeRequest.parse(change);
        if (
          share.state !== "revoked" ||
          share.shareId !== revoke.shareId ||
          share.generation !== revoke.expectedGeneration
        )
          return denied(502);
      }
    }
    if (operation?.reply === WorkLaunchReview && res.status !== 200) return denied(502);
    if (operation?.reply === WorkLaunchRefresh) {
      const { card, origin } = WorkLaunchRefresh.parse(parsed);
      const sessionId = card.workCard?.sessionId;
      if (
        res.status !== 200 ||
        origin.messageId !== call.path.split("/")[5] ||
        !sessionId ||
        card.actions.some((action) => action.kind === "open" && action.target !== `/work-zone/${sessionId}`)
      )
        return denied(502);
      const binding = lease.cards.get(origin.messageId);
      if (!binding) return denied(403);
      binding.ready = { ref: canonicalPromptBody(origin), sessionId };
    }
    if (operation?.reply === WorkLaunchOpen) {
      const open = WorkLaunchOpen.parse(parsed);
      if (
        res.status !== 200 ||
        open.sessionId !== lease.cards.get(call.path.split("/")[5]!)?.ready?.sessionId
      )
        return denied(502);
    }
    if (operation?.reply === WorkApproval) {
      const approval = WorkApproval.parse(parsed);
      const { decision } = ResolveApprovalRequest.parse("body" in call ? call.body : undefined);
      const parts = call.path.split("/");
      if (
        res.status !== 200 ||
        approval.workSessionId !== parts[4] ||
        approval.id !== parts[6] ||
        approval.decidedBy !== lease.viewer?.userId ||
        approval.decision !== decision ||
        approval.status !== (decision === "deny" ? "denied" : "approved")
      )
        return denied(502);
    }
    if (operation?.primary && operation.reply === WorkSession) {
      const session = WorkSession.parse(parsed);
      if (res.status !== 200 || session.id !== call.path.split("/")[4]) return denied(502);
    }
    if (operation?.reply === UpdateWorkSessionVisibilityResult) {
      const input = UpdateWorkSessionVisibilityRequest.parse("body" in call ? call.body : undefined);
      const { visibility } = UpdateWorkSessionVisibilityResult.parse(parsed);
      if (res.status !== 200 || visibility.kind !== input.kind) return denied(502);
    }
    if (operation?.reply === AssignWorkSessionResult) {
      const { session } = AssignWorkSessionResult.parse(parsed);
      if (
        res.status !== 200 ||
        session.id !== call.path.split("/")[4] ||
        session.createdBy !== lease.viewer?.userId
      )
        return denied(502);
    }
    if (
      operation?.primary &&
      (operation.reply === AssignPreview ||
        (operation.reply === AudiencePeople && call.path.startsWith("/api/v1/work-sessions/")) ||
        operation.reply === WorkProjectCreationTargets ||
        operation.reply === Ok) &&
      res.status !== 200
    )
      return denied(502);
    if (operation?.reply === WorkProjectCreation) {
      const creation = WorkProjectCreation.parse(parsed);
      if (call.method === "POST") {
        const input = WorkProjectCreationRequest.parse("body" in call ? call.body : undefined);
        if (
          res.status !== 202 ||
          creation.state !== "pending" ||
          creation.deviceId !== input.deviceId ||
          creation.parentId !== input.parentId ||
          creation.name !== input.name ||
          creation.sourceKind !== input.source.kind
        )
          return denied(502);
      } else if (res.status !== 200 || creation.id !== call.path.split("/")[5]) return denied(502);
    }
    if (operation?.primary && operation.reply === WorkProjectDetail) {
      const project = WorkProjectDetail.parse(parsed);
      const input = CreateWorkProjectRequest.parse("body" in call ? call.body : undefined);
      if (res.status !== 200 || project.parentId !== input.parentId || project.name !== input.name)
        return denied(502);
    }
    if (operation?.reply === WorkSessionFollow) {
      const result = WorkSessionFollow.parse(parsed);
      if (
        res.status !== 200 ||
        result.sessionId !== call.path.split("/")[4] ||
        result.following !== (call.method === "PUT")
      )
        return denied(502);
    }
    if (
      call.method === "POST" &&
      call.path.endsWith("/prompts") &&
      PromptOriginTarget.safeParse(call.path).success
    ) {
      const prompt = WorkPrompt.parse(parsed);
      if (
        res.status !== 200 ||
        prompt.workSessionId !== call.path.split("/")[4] ||
        !("viewer" in call) ||
        prompt.authorUserId !== call.viewer?.userId ||
        (prompt.operationId &&
          "body" in call &&
          prompt.operationId !== CreatePromptRequest.parse(call.body).operationId?.toLowerCase())
      )
        return denied(502);
    }
    if (
      call.method === "POST" &&
      call.path.endsWith("/steer") &&
      call.path.startsWith("/api/v1/work-sessions/")
    ) {
      const prompt = WorkPrompt.parse(parsed);
      const parts = call.path.split("/");
      // The steering controller need not be the original author.
      if (res.status !== 200 || prompt.workSessionId !== parts[4] || prompt.id !== parts[6])
        return denied(502);
    }
    if (
      operation?.admission &&
      !matchesAdmission(
        lease,
        operation.admission,
        res.status,
        call.path,
        "body" in call ? call.body : undefined,
        parsed,
      )
    )
      return denied(502);
    return {
      status: 200,
      data:
        call.path === "/api/auth/sign-in/email" || call.path === "/api/auth/sign-out" ? { ok: true } : parsed,
    };
  } catch {
    return denied(valid() ? 502 : 403);
  } finally {
    lease.pending.delete(permit);
  }
}

type NativeSocket = Electron.WebSocket;
type SocketBinding = {
  id: string;
  viewer: WorkspaceViewer;
  lease: Lease;
  active: () => boolean;
  permit?: Pending;
  native?: NativeSocket;
  timer?: ReturnType<typeof setTimeout>;
  expiresAt?: number;
  subscriptions: Map<string, "stream" | "joining" | "present">;
};

const ticket = z.object({
  token: z
    .string()
    .max(8192)
    .regex(/^[\w-]+\.[\w-]+\.[\w-]+$/),
});
const sameViewer = (viewer: WorkspaceViewer, me: MeResponse) =>
  viewer.sessionId === me.sessionId &&
  viewer.userId === me.user.id &&
  viewer.organizationId === me.organization.id;
// Bind the fresh response to this exact destination and viewer before reading
// the cookie. The API independently verifies the signature and live session.
function expiresAt(token: string, viewer: WorkspaceViewer, api: string) {
  const claims = AccessTokenClaims.parse(
    JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8")),
  );
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (
    claims.iss !== api ||
    audiences.length !== 1 ||
    audiences[0] !== api ||
    claims.iat > Math.floor(Date.now() / 1000) + 30 ||
    claims.exp <= claims.iat ||
    claims.exp - claims.iat > 600 ||
    claims.sid !== viewer.sessionId ||
    claims.sub !== viewer.userId ||
    claims.org !== viewer.organizationId
  )
    return 0;
  return claims.exp * 1000;
}

// The installed origin is cross-site. Chromium omits the SameSite cookie on
// that upgrade. Read only the host's HttpOnly session cookie in the same lease.
// The native socket has no ambient cookies and will not follow HTTP redirects.
async function readSessionCookie(session: Session, api: string, path: string) {
  const endpoint = new URL(api);
  const secure = endpoint.protocol === "https:";
  const name = secure ? "__Secure-ocw.session_token" : "ocw.session_token";
  const cookies = await session.cookies.get({ url: api + path, name, httpOnly: true });
  const [cookie] = cookies;
  if (
    cookies.length !== 1 ||
    !cookie ||
    cookie.name !== name ||
    cookie.domain !== endpoint.hostname ||
    cookie.hostOnly !== true ||
    cookie.httpOnly !== true ||
    cookie.path !== "/" ||
    cookie.secure !== secure ||
    cookie.sameSite !== "lax" ||
    (cookie.expirationDate !== undefined && !(cookie.expirationDate * 1000 > Date.now())) ||
    !SESSION_COOKIE_VALUE.test(cookie.value)
  )
    return null;
  return cookie;
}

async function sessionCookie(session: Session, api: string, path = "/ws") {
  const cookie = await readSessionCookie(session, api, path);
  return cookie && `${cookie.name}=${cookie.value}`;
}

const digest = (input: string) => createHash("sha256").update(input).digest("hex");

/** One main-window operation. Paired callers use a fresh challenge on every attempt.
 * A lost reply retains only a digest and an operation ID in this viewer's lease. */
async function sendPrompt(
  lease: Lease,
  api: string,
  call: WorkspaceRequest,
  viewer: WorkspaceViewer,
  proof: ReturnType<WorkspacePromptSource>,
  valid: () => boolean,
): Promise<WorkspaceReply> {
  const signal = AbortSignal.any([lease.cancel.signal, AbortSignal.timeout(15_000)]);
  const active = () => {
    try {
      return !signal.aborted && valid() && (!proof || proof.current());
    } catch {
      return false;
    }
  };
  if (call.method !== "POST" || !("body" in call) || !active()) return denied(403);
  const target = PromptOriginTarget.parse(call.path);
  const parsed =
    target === "/api/v1/work-sessions"
      ? installedStart.parse(call.body)
      : target === reviewPath
        ? WorkLaunchReviewRequest.parse(call.body)
        : CreatePromptRequest.strict().parse(call.body);
  const legacy = parsed.operationId ? null : digest(canonicalPromptBody([target, parsed]));
  const prior = legacy ? lease.implicitOperations.get(legacy) : undefined;
  if (prior?.pending) return denied(409);
  const operationId = parsed.operationId ?? prior?.id ?? randomUUID();
  const body = { ...parsed, operationId };
  const outgoing = WorkspaceRequest.parse({ ...call, body });
  const bytes = canonicalPromptBody(body);
  if (Buffer.byteLength(bytes) > (target === reviewPath ? 262144 : 131072)) return denied(400);
  if (legacy) {
    if (!prior && lease.implicitOperations.size >= 64) {
      const oldest = [...lease.implicitOperations].find(([, entry]) => !entry.pending);
      if (!oldest) return denied(429);
      lease.implicitOperations.delete(oldest[0]);
    }
    lease.implicitOperations.set(legacy, { id: operationId, pending: true });
  }
  let requesting = false;
  const permit = { url: api + PROMPT_ORIGIN_ROUTE, method: "POST", active: () => requesting && active() };
  try {
    if (!proof) {
      const result = await exchange(lease, api, outgoing, active);
      if (legacy && result.status === 200) lease.implicitOperations.delete(legacy);
      return result;
    }
    const request = PromptOriginRequest.parse({
      method: "POST",
      target,
      deviceId: proof.deviceId,
      generation: proof.generation,
      operationId,
      digest: digest(bytes),
    });
    lease.pending.add(permit);
    const initial = await sessionCookie(lease.session, api, target);
    if (!initial || !active()) return denied(403);
    const pinned = digest(initial);
    const sameLogin = async () => {
      if (!active()) return false;
      const cookie = await sessionCookie(lease.session, api, target);
      return active() && !!cookie && digest(cookie) === pinned;
    };
    requesting = true;
    const res = await lease.session.fetch(permit.url, {
      method: "POST",
      credentials: "include",
      redirect: "error",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      headers: {
        "x-ocw-client": "desktop",
        "x-ocw-workspace": "installed",
        "x-ocw-viewer": workspaceViewerKey(viewer),
        "content-type": "application/json",
      },
      body: JSON.stringify(request),
      signal,
    });
    requesting = false;
    if (!active() || res.status !== 200 || res.redirected || (res.url && res.url !== permit.url)) {
      void res.body?.cancel().catch(() => {});
      if (!active()) return denied(403);
      return denied(
        !res.redirected && (!res.url || res.url === permit.url) && res.status >= 400
          ? refusedStatus(res)
          : 502,
      );
    }
    if (!(await sameLogin())) return denied(403);
    const challenge = PromptOriginChallenge.parse(await readJson(res, active, 1024));
    if (!(await sameLogin())) return denied(403);
    if (
      challenge.operationId !== operationId ||
      challenge.expiresAt <= Date.now() ||
      challenge.expiresAt > Date.now() + PROMPT_ORIGIN_TTL_MS
    )
      return denied(502);
    const receipt = PromptOriginReceiptFrame.parse(await proof.confirm(challenge, signal));
    if (!(await sameLogin())) return denied(403);
    if (
      !receipt.accepted ||
      receipt.operationId !== operationId ||
      receipt.challengeId !== challenge.challengeId ||
      challenge.expiresAt <= Date.now()
    )
      return denied(502);
    lease.pending.delete(permit);
    const result = await exchange(lease, api, outgoing, active, undefined, {
      challengeId: challenge.challengeId,
      signal,
    });
    if (!(await sameLogin())) return denied(403);
    if (legacy && result.status === 200) lease.implicitOperations.delete(legacy);
    return result;
  } catch {
    return denied(active() ? 502 : 403);
  } finally {
    lease.pending.delete(permit);
    const entry = legacy && lease.implicitOperations.get(legacy);
    if (entry) entry.pending = false;
  }
}

// The renderer operation map remains limited to search and exact validation.
// An intent has a different body and reply and can only reach the supervised client.
async function editorIntent(
  lease: Lease,
  api: string,
  viewer: WorkspaceViewer,
  selection: WorkspaceEditorInput,
  binding: EditorBinding,
  valid: () => boolean,
  caller: AbortSignal,
): Promise<LocalSessionEditorResult> {
  const unavailable = { status: "unavailable" } as const;
  const { sessionId, checkoutGeneration, handle, kind, editor } = selection;
  const path = `/api/v1/work-sessions/${sessionId}/files/lookup`;
  const route = workspaceOperation("POST", path);
  if (
    route?.scope !== "member" ||
    route.body !== WorkSessionFileLookupRequest ||
    route.reply !== WorkSessionFileLookupResult
  )
    return unavailable;

  const { source, owner, socketPath } = binding;
  const { instanceId } = source;
  const { deviceId, generation } = owner;
  const lifetime = new AbortController();
  const signal = AbortSignal.any([caller, lease.cancel.signal, lifetime.signal, AbortSignal.timeout(15_000)]);
  // The control client reads its authority on each leg. A change during the
  // exchange must stop the next leg even before the final status is checked.
  const control = () => {
    try {
      if (
        signal.aborted ||
        !valid() ||
        !binding.current() ||
        source.instanceId !== instanceId ||
        owner.deviceId !== deviceId ||
        owner.generation !== generation ||
        owner.organizationId !== viewer.organizationId ||
        owner.ownerUserId !== viewer.userId
      )
        return null;
      const authority = source.control();
      return authority?.kind === "desktop-control-v1" ? authority : null;
    } catch {
      return null;
    }
  };
  const active = () => control() !== null;
  if (!active()) return unavailable;
  const cookies = lease.session.cookies;
  const cookieChanged = (_event: Electron.Event, cookie: Electron.Cookie) => {
    if (cookie.name === "ocw.session_token" || cookie.name === "__Secure-ocw.session_token") lifetime.abort();
  };
  const permit = { url: api + path, method: "POST", active };
  cookies.on("changed", cookieChanged);
  try {
    const initial = await sessionCookie(lease.session, api, path);
    if (!initial || !active()) return unavailable;
    const pinned = digest(initial);
    const sameLogin = async () => {
      if (!active()) return false;
      const current = await sessionCookie(lease.session, api, path);
      return active() && !!current && digest(current) === pinned;
    };
    const exact = WorkspaceRequest.parse({
      method: "POST",
      path,
      viewer,
      contentType: "application/json",
      body: { kind: "validate", checkoutGeneration, handle },
    });
    const lookup = await exchange(lease, api, exact, active, { signal });
    if (lookup.status !== 200 || !(await sameLogin()) || !active()) return unavailable;
    const [file] = WorkSessionFileLookupResult.parse(lookup.data).files;
    if (!file || file.handle !== handle || Date.parse(file.expiresAt) <= Date.now()) return unavailable;
    const operationId = randomUUID();
    const operation = LocalEditorOperation.parse({
      operationId,
      sessionId,
      kind,
      editor,
      checkoutGeneration,
      path: file.path,
      selectionExpiresAt: file.expiresAt,
    });
    const body = WorkSessionEditorRequest.parse({ operationId, kind, editor, checkoutGeneration, handle });
    if (lease.pending.size >= memberReadLimit || !active()) return unavailable;
    lease.pending.add(permit);
    const res = await lease.session.fetch(permit.url, {
      method: "POST",
      credentials: "include",
      redirect: "error",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      headers: {
        "x-ocw-client": "desktop",
        "x-ocw-workspace": "installed",
        "x-ocw-viewer": workspaceViewerKey(viewer),
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal,
    });
    lease.pending.delete(permit);
    if (!active() || res.status !== 200 || res.redirected || (res.url && res.url !== permit.url)) {
      void res.body?.cancel().catch(() => {});
      return unavailable;
    }
    const intent = WorkSessionEditorChallenge.parse(await readJson(res, active, 1024));
    if (
      !(await sameLogin()) ||
      !active() ||
      intent.operationId !== operationId ||
      intent.expiresAt <= Date.now() ||
      intent.expiresAt > Date.now() + 30_000 ||
      intent.expiresAt > Date.parse(file.expiresAt)
    )
      return unavailable;
    const result = LocalSessionEditorResult.parse(
      await requestDesktopEditor(
        { instanceId, control: () => (intent.expiresAt > Date.now() ? control() : null) },
        socketPath,
        api,
        owner,
        viewer,
        intent,
        operation,
        signal,
      ),
    );
    if (
      !(await sameLogin()) ||
      !active() ||
      intent.expiresAt <= Date.now() ||
      result.status !== (kind === "editorOpen" ? "opened" : "available")
    )
      return unavailable;
    return result;
  } finally {
    lease.pending.delete(permit);
    cookies.removeListener("changed", cookieChanged);
    lifetime.abort();
  }
}

/**
 * ADR-0185: approves the pairing this app started, as the signed-in member of its main window. Main-only: the page has no
 * operation for this path (`WORKSPACE_GENERIC_DENYLIST`) and never sees the code. The API checks the exact key again.
 */
async function ownPairing(
  lease: Lease,
  api: string,
  viewer: WorkspaceViewer,
  request: OwnPairingRequest,
  valid: () => boolean,
  caller: AbortSignal,
): Promise<boolean> {
  const signal = AbortSignal.any([caller, lease.cancel.signal, AbortSignal.timeout(15_000)]);
  const active = () => !signal.aborted && valid();
  const permit = { url: api + OWN_PAIRING_ROUTE, method: "POST", active };
  lease.pending.add(permit);
  try {
    if (!active()) return false;
    const res = await lease.session.fetch(permit.url, {
      method: "POST",
      credentials: "include",
      redirect: "error",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      headers: {
        "x-ocw-client": "desktop",
        "x-ocw-workspace": "installed",
        "x-ocw-viewer": workspaceViewerKey(viewer),
        "content-type": "application/json",
      },
      body: JSON.stringify(request),
      signal,
    });
    void res.body?.cancel().catch(() => {});
    return res.status === 200 && !res.redirected && (!res.url || res.url === permit.url);
  } finally {
    lease.pending.delete(permit);
  }
}

interface MountBinding {
  scope: MiniAppScope;
  alias: string;
  handle: string;
  expires: number;
}

function liveMount(lease: Lease, id: string) {
  const current = lease.mounts.get(id);
  if (current && current.expires > Date.now()) return current;
  lease.mounts.delete(id);
  return undefined;
}

/** The server mount handle never enters a renderer. The alias is local to a
 * single document, owner and release and dies with its lease. */
async function mountAction(lease: Lease, api: string, call: WorkspaceRequest, valid: () => boolean) {
  const [, , , , appId, verb] = call.path.split("/");
  if (call.method !== "POST" || !("body" in call)) return denied(400);
  if (verb === "mounts") {
    const { scope } = MiniAppMountRequest.parse(call.body);
    if (scope.appId !== appId) return denied(403);
    const response = await exchange(lease, api, call, valid);
    if (!valid() || response.status !== 200) return valid() ? response : denied(403);
    const mount = MiniAppMount.parse(response.data);
    for (const id of lease.mounts.keys()) liveMount(lease, id);
    const expires = Date.parse(mount.expiresAt);
    if (
      !sameAppScope(scope, mount.scope) ||
      expires <= Date.now() ||
      lease.mounts.has(mount.mountId) ||
      lease.mounts.size >= miniAppLimits.mountsPerSession
    )
      return denied(403);
    const alias = randomBytes(32).toString("base64url");
    lease.mounts.set(mount.mountId, { scope, expires, alias, handle: mount.handle });
    return { status: 200, data: { ...mount, handle: alias } };
  }
  const rpc = verb === "rpc" ? MiniAppRpc.parse(call.body) : undefined;
  const body = rpc ?? MiniAppMountRef.parse(call.body);
  const { mountId, scope, handle } = body;
  const current = liveMount(lease, mountId);
  if (!current || appId !== scope.appId || handle !== current.alias || !sameAppScope(scope, current.scope))
    return denied(403);
  if (verb === "close") lease.mounts.delete(mountId);
  const response = await exchange(
    lease,
    api,
    {
      method: "POST",
      path: call.path,
      body: { ...body, handle: current.handle },
      contentType: "application/json",
      viewer: lease.viewer,
    },
    valid,
  );
  if (!valid() || (verb !== "close" && liveMount(lease, mountId) !== current)) return denied(403);
  if (response.status !== 200) {
    lease.mounts.delete(mountId);
    return response;
  }
  if (verb === "renew") {
    current.expires = Date.parse(MiniAppRenewed.parse(response.data).expiresAt);
    if (!liveMount(lease, mountId)) return denied(403);
  } else if (rpc) {
    const answer = MiniAppRpcReply.parse(response.data);
    if (
      answer.mountId !== mountId ||
      !sameAppScope(scope, answer.scope) ||
      answer.seq !== rpc.seq ||
      answer.alias !== rpc.call.alias ||
      answer.op !== rpc.call.op
    ) {
      lease.mounts.delete(mountId);
      return denied(403);
    }
    if (
      answer.result.kind === "error" &&
      ["denied", "expired", "changed", "unavailable"].includes(answer.result.code)
    )
      lease.mounts.delete(mountId);
  }
  return response;
}

function allowedTopic(name: string, viewer: WorkspaceViewer, lease: Lease) {
  const parsed = parseTopic(name);
  return (
    name === topic("user", viewer.userId) ||
    name === topic("org", viewer.organizationId) ||
    (parsed?.prefix === "map" && !!liveMount(lease, parsed.id)) ||
    parsed?.prefix === "ws" ||
    parsed?.prefix === "conv" ||
    parsed?.prefix === "app"
  );
}

/** Fresh proof of one socket: the live viewer, a token of theirs and the cookie of the same session. A number is the
 * close code of a socket that has none. */
async function socketProof(
  lease: Lease,
  api: string,
  viewer: WorkspaceViewer,
  path: string,
  active: () => boolean,
): Promise<{ token: string; cookie: string; expiry: number } | 1006 | 4401> {
  // 4401 ends the renderer's connection until sign-in, so only an answer about the session may say it.
  const refused = (status: number) => (status === 401 || status === 403 ? 4401 : 1006);
  const me = await exchange(lease, api, { method: "GET", path: "/api/v1/me" }, active);
  if (!active() || me.status !== 200) return refused(me.status);
  if (!sameViewer(viewer, MeResponse.parse(me.data))) return 4401;
  const proof = await exchange(lease, api, { method: "GET", path: "/api/auth/token" }, active);
  if (!active() || proof.status !== 200) return refused(proof.status);
  const { token } = ticket.parse(proof.data);
  const expiry = expiresAt(token, viewer, api);
  if (expiry - Date.now() < 1000) return 4401;
  const cookie = await sessionCookie(lease.session, api, path);
  if (!active() || !cookie || expiry - Date.now() < 1000) return 4401;
  return { token, cookie, expiry };
}

/** Main-process net.WebSocket goes directly to the network context.
 * Supply the installed origin even when no webRequest hook is called. */
const socketOptions = (lease: Lease, proof: { token: string; cookie: string }) => ({
  origin,
  session: lease.session,
  protocols: [WS_PROTOCOL, WS_AUTH_PROTOCOL_PREFIX + proof.token],
  useSessionCookies: false,
  headers: { "x-ocw-client": "desktop", "x-ocw-workspace": "installed", Cookie: proof.cookie },
});

type LiveBinding = {
  id: string;
  target: WorkspaceLiveTarget;
  viewer: WorkspaceViewer;
  lease: Lease;
  active: () => boolean;
  permit?: Pending;
  native?: NativeSocket;
  timer?: ReturnType<typeof setTimeout>;
};

/** What a window may say on each kind of live socket. */
const LIVE_CLIENT = {
  browser: LiveClientFrame,
  work_browser: WorkLiveClientFrame,
  work_terminal: WorkTerminalClientFrame,
};
/** The largest control message of a live view. */
const LIVE_TEXT_MAX = 64 * 1024;

/**
 * ADR-0153: the live views of a window (a bot's page, a Work Zone session's page), beside its one realtime connection
 * and with the same proof. The window names a kind and an id; the address, the token and the cookie stay here. Frames
 * cross as bytes, control messages only when they fit their contract, and nothing of either is kept or logged.
 *
 * A live view is not cut when its token expires, unlike the realtime connection: the API checks the session of an open
 * view every five minutes, as it does for the web's, and cutting it would interrupt a person typing into a page.
 */
function liveViews(options: WorkspaceOptions, api: string) {
  const connect = options.connect ?? ((url, init) => new net.WebSocket(url, init));
  const views = new Map<string, LiveBinding>();
  function drop(view: LiveBinding, end?: { code: 1006 | 4401 } | { ended: 1000 | 4403 }, close = 1000) {
    if (views.get(view.id) !== view) return;
    const notify = end !== undefined && view.active();
    views.delete(view.id);
    clearTimeout(view.timer);
    if (view.permit) view.lease.pending.delete(view.permit);
    view.native?.close(close);
    if (!notify) return;
    const event: WorkspaceSocketEvent =
      "ended" in end
        ? { op: "ended", id: view.id, code: end.ended }
        : { op: "close", id: view.id, code: end.code };
    options.contents.send(WORKSPACE_IPC.event, event);
  }
  return {
    has: (id: string) => views.has(id),
    async open(
      lease: Lease,
      command: { id: string; viewer: WorkspaceViewer; live: WorkspaceLiveTarget },
      valid: () => boolean,
    ) {
      const { id, viewer, live: target } = command;
      if (
        views.has(id) ||
        views.size >= WORKSPACE_LIVE_MAX ||
        lease.switching ||
        lease.pending.size >= (lease.viewer ? memberLimit : guestLimit)
      )
        return false;
      if (lease.viewer && workspaceViewerKey(lease.viewer) !== workspaceViewerKey(viewer)) return false;
      const active = () => views.get(id) === view && valid();
      const view: LiveBinding = { id, target, viewer, lease, active };
      views.set(id, view);
      const fail = (code: 1006 | 4401) => {
        drop(view, { code });
        return true;
      };
      try {
        const path = workspaceLivePath(target);
        const proof = await socketProof(lease, api, viewer, path, active);
        if (typeof proof === "number") return fail(proof);
        const url = api.replace(/^http/, "ws") + path;
        const permit = { method: "GET", url, active: () => active() && Date.now() < proof.expiry };
        view.permit = permit;
        lease.pending.add(permit);
        const socket = connect(url, socketOptions(lease, proof));
        view.native = socket;
        socket.binaryType = "nodebuffer";
        view.timer = setTimeout(() => fail(1006), 15000);
        const emit = (event: WorkspaceSocketEvent) => {
          if (active()) options.contents.send(WORKSPACE_IPC.event, event);
          else drop(view);
        };
        socket.onopen = () => {
          if (!active() || socket.protocol !== WS_PROTOCOL) return fail(4401);
          lease.pending.delete(permit);
          clearTimeout(view.timer);
          emit({ op: "open", id });
        };
        socket.onmessage = ({ data }: { data: unknown }) => {
          if (typeof data === "string") {
            if (data.length > LIVE_TEXT_MAX) return;
            try {
              const contract = target.kind === "work_terminal" ? WorkTerminalServerFrame : LiveServerFrame;
              const frame = contract.safeParse(JSON.parse(data));
              if (frame.success) emit({ op: "message", id, data: JSON.stringify(frame.data) });
            } catch {
              // Not a control message: dropped, as the web does.
            }
          } else if (
            data instanceof Uint8Array &&
            data.byteLength > 0 &&
            data.byteLength <= WORKSPACE_LIVE_FRAME_BYTES
          ) {
            // A copy of exactly the frame: a pooled buffer would cross whole.
            emit({ op: "frame", id, data: new Uint8Array(data) });
          }
        };
        socket.onerror = () => fail(1006);
        socket.onclose = ({ code }: { code: number }) => {
          if (code === 1000 || code === 4403) drop(view, { ended: code });
          else fail(code === 4401 || code === 1008 ? 4401 : 1006);
        };
        return true;
      } catch {
        return fail(1006);
      }
    },
    dispatch(command: Exclude<WorkspaceSocketCommand, { op: "open" }>) {
      const view = views.get(command.id);
      if (!view) return false;
      if (!view.active()) {
        drop(view);
        return false;
      }
      if (command.op === "close") {
        drop(view, undefined, command.lost ? LIVE_LOST_CLOSE : 1000);
        return true;
      }
      const socket = view.native;
      if (socket?.readyState !== 1 || socket.protocol !== WS_PROTOCOL) return false;
      try {
        const contract = LIVE_CLIENT[view.target.kind];
        socket.send(JSON.stringify(contract.parse(JSON.parse(command.data))));
        return true;
      } catch {
        return false;
      }
    },
    disconnect() {
      for (const view of [...views.values()]) drop(view);
    },
    check(me: MeResponse | null) {
      for (const view of [...views.values()])
        if (!me || !sameViewer(view.viewer, me)) drop(view, { code: 4401 });
    },
  };
}

function realtime(options: WorkspaceOptions, api: string) {
  const connect = options.connect ?? ((url, init) => new net.WebSocket(url, init));
  let live: SocketBinding | undefined;
  function disconnect(code?: 1006 | 4401) {
    const binding = live;
    if (!binding) return;
    const notify = code !== undefined && binding.active();
    live = undefined;
    clearTimeout(binding.timer);
    if (binding.permit) binding.lease.pending.delete(binding.permit);
    binding.native?.close();
    if (notify) options.contents.send(WORKSPACE_IPC.event, { op: "close", id: binding.id, code });
  }

  async function open(
    lease: Lease,
    command: Extract<WorkspaceSocketCommand, { op: "open" }>,
    valid: () => boolean,
  ) {
    const { id, viewer } = command;
    if (live || lease.switching || lease.pending.size >= (lease.viewer ? memberLimit : guestLimit))
      return false;
    if (lease.viewer && workspaceViewerKey(lease.viewer) !== workspaceViewerKey(viewer)) return false;
    const active = () => live === binding && valid();
    const binding: SocketBinding = { id, viewer, lease, active, subscriptions: new Map() };
    live = binding;
    const fail = (code: 1006 | 4401 = 4401) => {
      if (live === binding) disconnect(code);
      return false;
    };
    try {
      const proof = await socketProof(lease, api, viewer, "/ws", active);
      if (typeof proof === "number") return fail(proof);
      const { expiry } = proof;
      binding.expiresAt = expiry;
      const url = `${api.replace(/^http/, "ws")}/ws`;
      const permit = { method: "GET", url, active: () => active() && Date.now() < expiry };
      binding.permit = permit;
      lease.pending.add(permit);
      const socket = connect(url, socketOptions(lease, proof));
      binding.native = socket;
      binding.timer = setTimeout(() => fail(1006), 15000);
      const emit = (event: WorkspaceSocketEvent) => {
        if (!active()) return fail();
        options.contents.send(WORKSPACE_IPC.event, event);
        return true;
      };
      socket.onopen = () => {
        if (!active() || socket.protocol !== WS_PROTOCOL) return fail();
        const lifetime = expiry - Date.now();
        if (lifetime <= 0) return fail(1006);
        lease.pending.delete(permit);
        clearTimeout(binding.timer);
        // Opening a new connection always obtains a fresh proof. Renew before expiry
        // and cap the timer even if a misconfigured peer returns an excessive expiry.
        binding.timer = setTimeout(() => fail(1006), Math.max(500, Math.min(lifetime - 10000, 590000)));
        emit({ op: "open", id });
      };
      socket.onmessage = ({ data }: { data: unknown }) => {
        // A suspended computer can deliver queued messages before its timer runs.
        if (Date.now() >= expiry) return fail(1006);
        if (!active() || socket.protocol !== WS_PROTOCOL || typeof data !== "string" || data.length > 262144)
          return fail();
        try {
          const frame = ServerFrame.parse(JSON.parse(data));
          if ("topic" in frame && frame.topic !== undefined) {
            const parsed = parseTopic(frame.topic);
            if (!allowedTopic(frame.topic, viewer, lease)) {
              if (parsed?.prefix === "map") {
                binding.subscriptions.delete(frame.topic);
                return;
              }
              return fail();
            }
            if (!binding.subscriptions.has(frame.topic)) return;
            if (frame.op === "revoked") {
              binding.subscriptions.delete(frame.topic);
              if (parsed?.prefix === "map") lease.mounts.delete(parsed.id);
            } else if (frame.op === "subscribed" && binding.subscriptions.get(frame.topic) === "joining") {
              binding.subscriptions.set(frame.topic, "present");
            } else if (
              frame.op === "resync" ||
              (frame.op === "err" && binding.subscriptions.get(frame.topic) === "joining")
            ) {
              binding.subscriptions.set(frame.topic, "stream");
            }
          }
          emit({ op: "message", id, data: JSON.stringify(frame) });
        } catch {
          return fail();
        }
      };
      socket.onerror = () => fail(1006);
      socket.onclose = ({ code }: { code: number }) =>
        fail(Date.now() < expiry && (code === 4401 || code === 1008) ? 4401 : 1006);
      return true;
    } catch {
      return fail();
    }
  }

  function dispatch(command: Exclude<WorkspaceSocketCommand, { op: "open" }>) {
    const binding = live;
    if (!binding || command.id !== binding.id) return false;
    if (!binding.active()) {
      disconnect();
      return false;
    }
    if (command.op === "close") {
      disconnect();
      return true;
    }
    if (binding.expiresAt !== undefined && Date.now() >= binding.expiresAt) {
      disconnect(1006);
      return false;
    }
    const socket = binding.native;
    if (socket?.readyState !== 1 || socket.protocol !== WS_PROTOCOL) return false;
    try {
      const frame = ClientFrame.parse(JSON.parse(command.data));
      if (frame.op === "eph") {
        // ClientFrame accepts only the strict activity signal on a ws topic.
        // Require a foreground subscription acknowledged on this same socket.
        if (frame.type === EphemeralTypes.workSessionActivity) {
          if (options.attachment || binding.subscriptions.get(frame.topic) !== "present") return false;
        } else if (
          frame.type !== EphemeralTypes.userTyping ||
          parseTopic(frame.topic)?.prefix !== "conv" ||
          !binding.subscriptions.has(frame.topic) ||
          !z.strictObject({ threadRootId: Id.nullable() }).safeParse(frame.data).success
        )
          return false;
      } else if ("topic" in frame) {
        if (
          !allowedTopic(frame.topic, binding.viewer, binding.lease) &&
          !(frame.op === "unsub" && binding.subscriptions.has(frame.topic))
        )
          return false;
        if (frame.op === "sub") {
          if (binding.subscriptions.size >= 256 && !binding.subscriptions.has(frame.topic)) return false;
          binding.subscriptions.set(
            frame.topic,
            frame.presence && parseTopic(frame.topic)?.prefix === "ws" ? "joining" : "stream",
          );
        } else binding.subscriptions.delete(frame.topic);
      }
      socket.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }
  return {
    open,
    dispatch,
    disconnect,
    check(me: MeResponse | null) {
      if (live && (!me || !sameViewer(live.viewer, me))) disconnect(4401);
    },
  };
}

export function createWorkspaceTransport(options: WorkspaceOptions) {
  const { server, contents, renderer, defaultSession } = options;
  if (
    normalizeServerUrl(server) !== server ||
    renderer === defaultSession ||
    renderer.isPersistent() ||
    contents.session !== renderer
  )
    throw new Error("Invalid workspace binding");
  const api = options.api ?? deriveApiUrl(server);
  const { attachment } = options;
  if (
    normalizeServerUrl(api) !== api ||
    (attachment &&
      (attachment.api !== api ||
        attachment.server !== server ||
        attachment.session === renderer ||
        attachment.session === defaultSession ||
        attachment.session.isPersistent() ||
        !attachment.valid()))
  )
    throw new Error("Invalid workspace session");
  let checked = false;
  const channel = realtime(options, api);
  const views = liveViews(options, api);
  const used = new WeakSet<Session>();
  let closed = false;
  let generation = 0;
  let current: Lease | undefined;
  // ADR-0138: only the main window keeps its sign-in. `epoch` fences a late restore or save after any forget.
  const persist = attachment ? undefined : options.persist;
  let epoch = 0;
  let savedDigest: string | null = null;

  function trusted(event: IpcMainInvokeEvent) {
    try {
      const frame = event?.senderFrame;
      return (
        !closed &&
        (options.live?.() ?? true) &&
        (!attachment || attachment.valid()) &&
        !contents.isDestroyed() &&
        event?.sender === contents &&
        contents.session === renderer &&
        contents.getURL() === login &&
        !!frame &&
        frame === contents.mainFrame &&
        !frame.detached &&
        frame.parent === null &&
        frame.url === login &&
        frame.origin === origin
      );
    } catch {
      return false;
    }
  }

  function networkSession() {
    const session = options.network();
    if (session === renderer || session === defaultSession || session.isPersistent() || used.has(session))
      throw new Error("Invalid network partition");
    used.add(session);
    return session;
  }

  /** Sign-out-like events drop the stored sign-in; quit, navigation and window close never do. */
  function forget() {
    epoch++;
    savedDigest = null;
    if (persist) void persist.clear().catch(() => {});
  }

  async function restore(lease: Lease, store: WorkspaceSessionPersistence) {
    const version = epoch;
    const live = () => current === lease && !closed && epoch === version;
    try {
      const saved = await store.load(api);
      if (!saved || !live()) return;
      await lease.session.cookies.set({
        url: api,
        name: saved.name,
        value: saved.value,
        httpOnly: true,
        secure: api.startsWith("https:"),
        sameSite: "lax",
        path: "/",
        expirationDate: saved.expires / 1000,
      });
      if (!live()) await lease.session.cookies.remove(api, saved.name).catch(() => {});
    } catch {
      // An empty jar shows the sign-in page.
    }
  }

  async function remember(lease: Lease) {
    if (!persist) return;
    const version = epoch;
    const cookie = await readSessionCookie(lease.session, api, "/api/v1/me");
    // A session-only cookie means the member did not ask to be remembered.
    if (!cookie || cookie.expirationDate === undefined) return;
    // A window that is no longer live (an unpair or a server change in progress) never writes the sign-in back.
    if (current !== lease || !lease.viewer || closed || epoch !== version || !(options.live?.() ?? true))
      return;
    const expires = Math.floor(cookie.expirationDate * 1000);
    const key = digest(`${cookie.value}\n${expires}`);
    if (key === savedDigest) return;
    savedDigest = key;
    await persist.save({
      api,
      name: cookie.name as StoredWorkspaceSession["name"],
      value: cookie.value,
      expires,
    });
  }

  function acquire(restorable = false) {
    if (current) return current;
    const session = attachment?.session ?? networkSession();
    const next: Lease = {
      session,
      cancel: new AbortController(),
      pending: attachment?.pending ?? new Set(),
      viewer: attachment?.viewer,
      mounts: new Map(),
      launches: new Map(),
      cards: new Map(),
      implicitOperations: new Map(),
      switching: false,
      restore: null,
    };
    if (!attachment) protect(session, next.pending);
    current = next;
    if (persist && restorable) next.restore = restore(next, persist);
    return next;
  }

  function invalidate() {
    current?.launches.clear();
    current?.cards.clear();
    checked = false;
    generation++;
    options.invalidate?.();
  }

  function attach(): WorkspaceAttachment | null {
    const lease = current;
    if (attachment || !checked || !lease?.viewer || lease.switching || closed || contents.isDestroyed())
      return null;
    const version = generation;
    const viewer = lease.viewer;
    const frame = contents.mainFrame;
    const valid = () =>
      version === generation &&
      checked &&
      current === lease &&
      !lease.switching &&
      !!lease.viewer &&
      workspaceViewerKey(viewer) === workspaceViewerKey(lease.viewer) &&
      trusted({ sender: contents, senderFrame: frame } as IpcMainInvokeEvent);
    return valid() ? { api, server, session: lease.session, viewer, pending: lease.pending, valid } : null;
  }

  function retire() {
    channel.disconnect();
    views.disconnect();
    invalidate();
    const previous = current;
    current = undefined;
    if (!previous) return;
    previous.transfers?.close();
    previous.mounts.clear();
    previous.implicitOperations.clear();
    previous.cancel.abort();
    if (attachment) return;
    previous.pending.clear();
    void previous.session.closeAllConnections().catch(() => {});
    void previous.session.clearStorageData().catch(() => {});
  }

  async function request(event: IpcMainInvokeEvent, input: unknown): Promise<WorkspaceReply> {
    if (!trusted(event)) return denied(403);
    const parsed = WorkspaceRequest.safeParse(input);
    if (!parsed.success) return denied(400);
    const call = parsed.data;
    const op = workspaceOperation(call.method, call.path);
    const signingIn = call.path === "/api/auth/sign-in/email" || op?.scope === "join";
    const viewer = "viewer" in call ? call.viewer : undefined;
    const signingOut = call.path === "/api/auth/sign-out";
    if (attachment && (signingIn || signingOut || (!viewer && call.path !== "/api/v1/me")))
      return denied(403);
    // Never reuse a jar after a sign-in attempt. A late response may still set
    // cookies even after its IPC reply and all pending fetches have been retired.
    if (
      (op?.scope === "join" || op?.scope === "public" || call.path === "/api/v1/password-reset/request") &&
      current?.viewer
    )
      return denied(403);
    if (signingIn) forget();
    if (signingIn) retire();
    // A sign-in, join, invitation or password-reset jar never receives the stored sign-in.
    const restorable = !signingIn && op?.scope !== "public" && call.path !== "/api/v1/password-reset/request";
    let lease: Lease;
    try {
      lease = acquire(restorable);
    } catch {
      return denied(403);
    }
    if (lease.restore) {
      await lease.restore;
      if (current !== lease || !trusted(event)) return denied(403);
    }
    if (lease.switching) return denied(409);
    const sameOwner = () =>
      !viewer || (!!lease.viewer && workspaceViewerKey(lease.viewer) === workspaceViewerKey(viewer));
    if (op?.reply === WorkSessionFileLookupResult) {
      if (attachment) return denied(403);
      // Admit only the two public lookup variants on this shared POST route.
      if (call.method !== "POST" || !("body" in call)) return denied(400);
      const lookup = WorkSessionFileLookupRequest.safeParse(call.body);
      if (!lookup.success || (lookup.data.kind !== "search" && lookup.data.kind !== "validate"))
        return denied(400);
    }
    if (op?.primary && attachment) return denied(403);
    const checkedWorkspace =
      op?.primary ||
      op?.reply === WorkSessionFileLookupResult ||
      op?.reply === WorkSessionFollow ||
      op?.reply === WorkHistoryPage ||
      op?.reply === WorkTranscriptPage;
    if (!sameOwner() || (checkedWorkspace && !checked)) return denied(403);
    const body = "body" in call ? call.body : undefined;
    const action =
      op?.reply === WorkLaunchOpen || (op?.reply === WorkSessionFollow && body !== undefined)
        ? WorkLaunchAction.parse(body).origin
        : null;
    const card = action && lease.cards.get(action.messageId);
    if (
      action &&
      (!card ||
        card.ready?.ref !== canonicalPromptBody(action) ||
        (op?.reply === WorkSessionFollow && card.ready.sessionId !== call.path.split("/")[4]))
    )
      return denied(403);
    // The latest refresh owns this slot even if it returns a denial before a
    // previous response. A late read can never restore a retired card.
    const reading = op?.reply === WorkLaunchRefresh ? { messageId: call.path.split("/")[5]! } : null;
    if (reading) retain(lease.cards, reading.messageId, reading);
    if (signingOut) {
      forget();
      channel.disconnect();
      views.disconnect();
      invalidate();
      lease.transfers?.close();
      lease.cancel.abort();
      lease.cancel = new AbortController();
    }
    const refresh = call.path === "/api/v1/me" && lease.viewer !== undefined;
    const limit = viewer ? memberReadLimit : refresh ? memberIdentityLimit : guestLimit;
    if (lease.pending.size >= limit && !signingOut) return denied(429);
    lease.switching = signingIn || signingOut;
    const version = generation;
    const valid = () =>
      generation === version &&
      current === lease &&
      trusted(event) &&
      sameOwner() &&
      (!checkedWorkspace || checked);
    if (viewer) {
      if (call.path === "/workspace/viewer") {
        if (!options.approveViewer) return denied(403);
        const correlation =
          "body" in call
            ? z.strictObject({ correlation: z.uuidv4() }).parse(call.body).correlation
            : undefined;
        const data = await options.approveViewer(correlation, valid);
        return valid() ? { status: 200, data } : denied(403);
      }
      if (
        !op?.generic &&
        call.method === "POST" &&
        /^\/api\/v1\/mini-apps\/[^/]+\/(mounts|renew|rpc|close)$/.test(call.path)
      )
        return mountAction(lease, api, call, valid);
      if (!lease.transfers)
        lease.transfers = workspaceTransfers(
          {
            api,
            session: lease.session,
            pending: lease.pending,
            objects: networkSession,
            chooseSave: options.chooseSave,
            readJson,
            forwardError: forwardedError,
          },
          viewer,
        );
      if (lease.transfers.owner !== workspaceViewerKey(viewer)) return denied(403);
      if (call.path === "/workspace/transfer") {
        const output = await lease.transfers.handle(
          WorkspaceTransferRequest.parse(call).body,
          valid,
          () => !attachment && checked,
        );
        return valid() ? output : denied(403);
      }
    }
    // Byte transfers and raw uploads only run through the transfer steps above.
    if (op?.transfer || op?.raw) return denied(400);
    let proof: ReturnType<WorkspacePromptSource> = null;
    if (viewer && call.method === "POST" && PromptOriginTarget.safeParse(call.path).success) {
      if (attachment || !checked) return denied(403);
      try {
        proof = options.promptOrigin?.(api, viewer) ?? null;
      } catch (error) {
        return error instanceof LocalRuntimeUnavailable ? localRuntimeReply(error.reason) : denied(403);
      }
    }
    const paired = proof ? `${proof.deviceId}:${proof.generation}` : "";
    const reference =
      op?.admission === "start"
        ? installedStart.parse(body).origin
        : op?.reply === WorkLaunchReview
          ? WorkLaunchReviewRequest.parse(body).previousReview
          : undefined;
    const bound = reference && lease.launches.get(reference.operationId);
    const boundToLease = () =>
      valid() &&
      (!action || lease.cards.get(action.messageId) === card) &&
      (!reading || lease.cards.get(reading.messageId) === reading) &&
      (!reference ||
        (!!bound &&
          bound.ref === reviewKey(reference) &&
          bound.paired === paired &&
          bound.expires > Date.now() &&
          lease.launches.get(reference.operationId) === bound));
    if (!boundToLease()) return denied(403);
    const res =
      viewer &&
      (proof ||
        (call.method === "POST" &&
          call.path.endsWith("/prompts") &&
          PromptOriginTarget.safeParse(call.path).success))
        ? await sendPrompt(lease, api, call, viewer, proof, boundToLease).catch(() => denied(403))
        : await exchange(lease, api, call, boundToLease);
    if (!valid()) {
      if (lease === current && generation === version) retire();
      return denied(403);
    }
    lease.switching = false;
    if (!boundToLease()) return denied(403);
    if (
      op?.reply === WorkLaunchReview &&
      res.status === 200 &&
      !rememberReview(lease, body, res.data, paired)
    )
      return denied(502);
    if (reading && res.status !== 200) lease.cards.delete(reading.messageId);
    if (action && [401, 403, 404].includes(res.status)) lease.cards.delete(action.messageId);
    if (op?.primary && res.status === 401) {
      forget();
      retire();
      return res;
    }
    if ((call.path === "/api/v1/me" || op?.scope === "join") && (res.status === 200 || res.status === 401)) {
      const member = res.status === 200 ? MeResponse.parse(res.data) : null;
      channel.check(member);
      views.check(member);
      // A stored cookie never reached a public or password-reset jar, so only a restorable jar's 401 disproves it.
      if (call.path === "/api/v1/me" && res.status === 401 && lease.restore !== null) forget();
      if (lease.viewer && (!member || !sameViewer(lease.viewer, member))) {
        forget();
        invalidate();
        lease.cancel.abort();
        lease.cancel = new AbortController();
        lease.transfers?.close();
        lease.transfers = undefined;
        lease.mounts.clear();
        lease.implicitOperations.clear();
        if (attachment) return denied(403);
      }
      const becameActive = !checked && !!member;
      checked = !!member;
      lease.viewer = member
        ? { sessionId: member.sessionId, userId: member.user.id, organizationId: member.organization.id }
        : undefined;
      if (becameActive) options.authenticated?.();
      if (member && persist) void remember(lease).catch(() => {});
    }
    if (signingOut || (signingIn && res.status !== 200)) retire();
    if (call.path === "/api/v1/files/preview-token" && res.status === 200) {
      const grant = PreviewTokenResponse.parse(res.data);
      if (!viewer || !options.approvePreview || !(await options.approvePreview(grant, valid)) || !valid())
        return denied(403);
      return { status: 200, data: grant };
    }
    // ADR-0173: opening a made app also admits its page into one frame of this document.
    if (call.method === "POST" && APP_OPEN.test(call.path) && res.status === 200) {
      const opened = AppOpened.safeParse(res.data);
      if (!viewer || !opened.success || !options.approveApp?.(opened.data.url, valid)) return denied(403);
      return res;
    }
    // A generic reply is the API's own JSON. It never becomes a main-held link or upload grant.
    if (viewer && lease.transfers && !op?.generic) {
      try {
        return lease.transfers.project(call.path, "body" in call ? call.body : undefined, res);
      } catch {
        return denied(502);
      }
    }
    return res;
  }
  return {
    request,
    attach,
    trusted,
    /** Dedicated main-only caller. No renderer workspace request may choose this method or its source. */
    async sessionEditor(
      event: IpcMainInvokeEvent,
      input: unknown,
      source: WorkspaceEditorSource,
      signal: AbortSignal,
    ): Promise<LocalSessionEditorResult> {
      const unavailable = { status: "unavailable" } as const;
      try {
        const scope = attach();
        const lease = current;
        const selected = WorkspaceEditorInput.safeParse(input);
        if (
          !selected.success ||
          !scope ||
          !lease ||
          signal.aborted ||
          !trusted(event) ||
          lease.pending.size >= memberReadLimit
        )
          return unavailable;
        const binding = source(api, scope.viewer);
        const valid = () => binding?.contents === contents && scope.valid() && trusted(event);
        if (!binding || !valid()) return unavailable;
        return await editorIntent(lease, api, scope.viewer, selected.data, binding, valid, signal);
      } catch {
        return unavailable;
      }
    },
    /** Dedicated main-only caller (ADR-0185), after the person confirmed it in a native window. */
    async approveOwnPairing(
      event: IpcMainInvokeEvent,
      input: OwnPairingRequest,
      signal: AbortSignal,
    ): Promise<boolean> {
      try {
        const scope = attach();
        const lease = current;
        const request = OwnPairingRequest.safeParse(input);
        if (!request.success || !scope || !lease || signal.aborted || lease.pending.size >= memberReadLimit)
          return false;
        const valid = () => scope.valid() && trusted(event);
        return valid() && (await ownPairing(lease, api, scope.viewer, request.data, valid, signal));
      } catch {
        return false;
      }
    },
    authorize(event: IpcMainInvokeEvent) {
      const version = generation;
      const viewer = current?.viewer;
      const active = () =>
        checked &&
        version === generation &&
        !!viewer &&
        !!current?.viewer &&
        !current.switching &&
        workspaceViewerKey(viewer) === workspaceViewerKey(current.viewer) &&
        trusted(event);
      return active() ? active : null;
    },
    // No renderer-selected endpoints, cookies or arbitrary headers. Only a
    // transport failure may use the short-lived, reduction-only fallback.
    async folderIdentity(event: IpcMainInvokeEvent, deviceId: string, signal: AbortSignal) {
      const binding = attach();
      const lease = current;
      if (
        !binding ||
        !lease ||
        signal.aborted ||
        !trusted(event) ||
        lease.pending.size >= memberIdentityLimit
      )
        throw new Error("Folder access unavailable");
      const valid = () => !signal.aborted && binding.valid() && trusted(event);
      const path = "/api/v1/local-folders/desktop/" + Id.parse(deviceId);
      const call = WorkspaceRequest.parse({ method: "GET", path, viewer: binding.viewer });
      let offline = false;
      const reply = await exchange(lease, api, call, valid, {
        signal,
        offline() {
          offline = true;
        },
      });
      if (!valid()) throw new Error("Workspace changed");
      if (offline) return null;
      if (reply.status !== 200) throw new Error("Folder access denied");
      const who = FolderDesktopIdentity.parse(reply.data);
      if (
        who.deviceId !== deviceId ||
        who.organizationId !== binding.viewer.organizationId ||
        who.ownerId !== binding.viewer.userId
      )
        throw new Error("Folder owner changed");
      return who;
    },
    async socket(event: IpcMainInvokeEvent, input: unknown) {
      if (!trusted(event)) return false;
      const parsed = WorkspaceSocketCommand.safeParse(input);
      if (!parsed.success) return false;
      const command = parsed.data;
      if (command.op !== "open")
        return views.has(command.id) ? views.dispatch(command) : channel.dispatch(command);
      const version = generation;
      try {
        const lease = acquire(true);
        if (lease.restore) {
          await lease.restore;
          if (generation !== version || current !== lease || !trusted(event)) return false;
        }
        const valid = () => generation === version && current === lease && trusted(event);
        return command.live
          ? await views.open(lease, { ...command, live: command.live }, valid)
          : await channel.open(lease, command, valid);
      } catch {
        return false;
      }
    },
    navigate() {
      channel.disconnect();
      views.disconnect();
      const lease = current;
      if (
        lease?.pending.size &&
        (!lease.viewer || lease.switching || [...lease.pending].some((p) => p.method !== "GET"))
      ) {
        retire();
        return;
      }
      invalidate();
      if (lease) {
        lease.transfers?.close();
        lease.transfers = undefined;
        lease.mounts.clear();
        lease.cancel.abort();
        if (!attachment) lease.pending.clear();
        lease.cancel = new AbortController();
      }
    },
    close() {
      if (closed) return;
      closed = true;
      retire();
    },
  };
}
