import { createHash, randomUUID } from "node:crypto";
import { linkSync } from "node:fs";
import { type FileHandle, open, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  CONVERT_LIMITS,
  ConversationExport,
  EXPORT_LIMITS,
  exportContentType,
  IMPORT_LIMITS,
  MEMORY_LIMITS,
  MemoryFile,
  miniAppLimits,
  PERSONAL_EXPORT_LIMITS,
  PersonalExportReceipt,
  PersonalExportStatus,
  PRIVATE_CONFIRMATION_HEADER,
  SANDBOX_LIMITS,
  SAVED_FILES_MAX_BYTES,
  SESSION_ARTIFACT_DOCUMENT_MAX_BYTES,
  type SessionArtifactItem,
  SessionArtifactLink,
  SessionArtifactLinkRequest,
  SessionArtifactList,
  SkillFileContentView,
  STORE_SKILL_LIMITS,
  sessionArtifactContentType,
  WORKSPACE_CHUNK_BYTES,
  type WorkspaceReply,
  WorkspaceRequest,
  type WorkspaceTransferStep,
  type WorkspaceViewer,
  workspaceOperation,
  workspaceViewerKey,
} from "@ocw/contracts";
import type { Session } from "electron";
import { z } from "zod";

interface Permit {
  method: string;
  url: string;
  active(): boolean;
}
type Open = Extract<WorkspaceTransferStep, { op: "open" }>;
interface Network {
  api: string;
  session: Session;
  pending: Set<Permit>;
  objects(): Session;
  chooseSave?(name: string): Promise<string | undefined>;
  readJson(response: Response, active: () => boolean, limit: number): Promise<unknown>;
  /** The API's standard error fields only (ADR-0116). */
  forwardError?(response: Response, active: () => boolean): Promise<WorkspaceReply>;
}

interface ObjectGrant {
  url: string;
  /** A member link may only be redeemed by this viewer for the exact attachment requested. */
  memberLink?: string;
  method: "GET" | "PUT";
  expires: number;
  size?: number;
  contentType?: string;
  maximum: number;
}

interface Artifact {
  item: SessionArtifactItem;
  action: SessionArtifactLinkRequest["action"];
  link: SessionArtifactLink;
  name: string;
  previewRead?: boolean;
}

export function privateArtifactReply(response: Response) {
  const rules = response.headers
    .get("cache-control")
    ?.toLowerCase()
    .split(",")
    .map((rule) => rule.trim());
  return !!rules?.includes("private") && rules.includes("no-store") && !rules.includes("public");
}

interface Stream {
  artifact?: Artifact;
  archive?: Extract<PersonalExportStatus, { status: "ready" }>;
  input: Open;
  active(): boolean;
  cancel: AbortController;
  expire: NodeJS.Timeout;
  busy: boolean;
  saveable?: boolean;
  declared?: number;
  release?: () => void;
  grant?: ObjectGrant;
  maximum: number;
  size: number;
  reader?: ReadableStreamDefaultReader<Uint8Array>;
  rest?: Uint8Array;
  parts?: Uint8Array[];
}

const maxFile = SAVED_FILES_MAX_BYTES;
const number = z.int().nonnegative();
const result = (status: number, data: unknown = null): WorkspaceReply => ({ status, data });
const maxActive = 8;
const maxPendingUploads = IMPORT_LIMITS.hardMaxBytes;
const media = /^[a-zA-Z0-9.+_-]+\/[a-zA-Z0-9.+_-]+$/;
const limits = {
  artifact: SESSION_ARTIFACT_DOCUMENT_MAX_BYTES,
  archive: PERSONAL_EXPORT_LIMITS.bytes,
  memory: MEMORY_LIMITS.fileBytes,
  skill: STORE_SKILL_LIMITS.textBytes,
  export: EXPORT_LIMITS.bytes,
  file: maxFile,
  document: CONVERT_LIMITS.output,
  private: 64 * 1024,
  turn: 4 * 1024 * 1024,
  source: miniAppLimits.sourceBytes,
  csv: miniAppLimits.exportBytes,
  zip: STORE_SKILL_LIMITS.versionBytes * 50,
  sandbox: 64 * 1024,
  // ADR-0116: the JSON reply of a raw member upload, the same bound as a generic member reply.
  raw: 2 * 1024 * 1024,
};

// The `proxy` profile serves the bucket on the workspace origin (OCW_S3_PUBLIC_URL equals
// OCW_PUBLIC_API_URL). An object there needs a bucket and a key, and it is never a route the
// workspace answers itself. It is still fetched only in the credential-free object partition.
const workspaceRoute = /^\/(?:api|ws|runtime|docs|health|agent-channel|\.well-known)(?:[/.]|$)/i;
function objectOnWorkspace(url: URL) {
  let path: string;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    return false;
  }
  // Check the decoded form too: a proxy may match routes after percent-decoding.
  return [url.pathname, path].every((p) => /^\/[^/]+\/[^/]/.test(p) && !workspaceRoute.test(p));
}

// An object capability stays in main. The renderer sees a one-use, random
// handle for the original operation and cannot select a destination or header.
function destination(api: string, raw: string) {
  const url = new URL(raw);
  const local = (host: string) => ["127.0.0.1", "localhost", "[::1]"].includes(host);
  const workspace = new URL(api);
  const permitted =
    url.protocol === "https:" ||
    (url.protocol === "http:" &&
      workspace.protocol === "http:" &&
      local(workspace.hostname) &&
      local(url.hostname));
  if (
    !permitted ||
    (url.origin === workspace.origin && !objectOnWorkspace(url)) ||
    url.username ||
    url.password ||
    url.hash ||
    url.href !== raw ||
    raw.length > 8192 ||
    !/^[0-9a-f]{64}$/i.test(url.searchParams.get("X-Amz-Signature") ?? "") ||
    url.searchParams.get("X-Amz-Algorithm") !== "AWS4-HMAC-SHA256" ||
    !/^[1-9]\d{0,5}$/.test(url.searchParams.get("X-Amz-Expires") ?? "")
  )
    throw new Error("Invalid object destination");
  for (const key of url.searchParams.keys())
    if (url.searchParams.getAll(key).length !== 1) throw new Error("Ambiguous signature");
  return raw;
}

// A second, in-memory partition with no access to the workspace cookie jar.
// Chromium may populate ambient headers. Drop them again at the wire boundary.
function isolateStorage(session: Session, permits: Set<Permit>) {
  const allowed = (req: { url: string; method: string }) =>
    Array.from(permits).some((p) => p.url === req.url && p.method === req.method && p.active());
  session.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
  session.setPermissionCheckHandler(() => false);
  session.webRequest.onBeforeRequest((request, done) => done({ cancel: !allowed(request) }));
  session.webRequest.onBeforeSendHeaders((request, done) => {
    if (!allowed(request)) return done({ cancel: true });
    const requestHeaders = { ...request.requestHeaders };
    for (const key of Object.keys(requestHeaders)) {
      if (/^(?:cookie2?|authorization|proxy-authorization|referer|origin|x-ocw-.*)$/i.test(key))
        delete requestHeaders[key];
    }
    done({ requestHeaders });
  });
  session.webRequest.onHeadersReceived((request, done) => {
    if (!allowed(request) || (request.statusCode >= 300 && request.statusCode < 400))
      return done({ cancel: true });
    const responseHeaders = { ...request.responseHeaders };
    for (const key of Object.keys(responseHeaders))
      if (/^set-cookie2?$/i.test(key)) delete responseHeaders[key];
    done({ responseHeaders });
  });
}

/** Exactly one authenticated viewer in one document generation owns a pool. */
export function workspaceTransfers(network: Network, viewer: WorkspaceViewer) {
  const grants = new Map<string, ObjectGrant>();
  const streams = new Map<string, Stream>();
  const objectPermits = new Set<Permit>();
  let storage: Session | undefined;
  let closed = false;
  let saving = false;
  let pendingBytes = 0;
  const owner = workspaceViewerKey(viewer);

  function ticket(grant: ObjectGrant, forSkill = false) {
    const now = Date.now();
    if (grant.memberLink !== undefined) {
      if (
        grant.method !== "GET" ||
        !/^\/api\/v1\/attachments\/[a-f0-9-]+\/link$/i.test(grant.memberLink) ||
        grant.url !== network.api + grant.memberLink.replace(/\/link$/, "/download?content=1")
      )
        throw new Error("Invalid attachment destination");
    } else destination(network.api, grant.url);
    if (!Number.isFinite(grant.expires) || grant.expires <= now) throw new Error("Expired object");
    for (const [id, entry] of grants) if (entry.expires <= now) grants.delete(id);
    if (closed || grants.size >= 128) throw new Error("Resource limit");
    // SkillFileContentView requires an HTTPS-shaped URL. This reserved origin
    // is never resolved or fetched. Only an exact entry in this map is usable.
    const key = (forSkill ? "https://object.invalid/" : "ocw-transfer://object/") + randomUUID();
    grants.set(key, { ...grant, expires: Math.min(grant.expires, now + 5 * 60_000) });
    return key;
  }

  function project(path: string, body: unknown, reply: WorkspaceReply): WorkspaceReply {
    if (reply.status !== 200 || !reply.data || typeof reply.data !== "object") return reply;
    const record = reply.data as Record<string, unknown>;
    if ("url" in record && (/\/link$/.test(path) || path.startsWith("/api/v1/files/media?"))) {
      const url = z.string().parse(record.url);
      if (path.startsWith("/api/v1/files/media?") && url === path.replace("/media?", "/media/stream?"))
        return reply;
      // Only the exact member download of this attachment is redeemed with the viewer's session.
      // Any other URL, including a presigned object on the workspace origin, is an object grant.
      const member =
        /^\/api\/v1\/attachments\/[a-f0-9-]+\/link$/i.test(path) &&
        url === network.api + path.replace(/\/link$/, "/download?content=1");
      return result(200, {
        ...record,
        url: ticket({
          url,
          method: "GET",
          ...(member ? { memberLink: path } : {}),
          expires: Date.parse(z.string().parse(record.expiresAt)),
          maximum: maxFile,
        }),
      });
    }
    if (
      path.startsWith("/api/v1/skills/") &&
      /\/versions\/(?:\d+|working)\/files\//.test(path) &&
      record.downloadUrl
    ) {
      const url = z.string().parse(record.downloadUrl);
      const bytes = number.max(STORE_SKILL_LIMITS.binaryBytes).parse(record.bytes);
      return result(200, {
        ...record,
        downloadUrl: ticket({ url, method: "GET", expires: Date.now() + 60_000, maximum: bytes }, true),
      });
    }
    // ADR-0116: a skill working-copy binary. The presigned PUT becomes a main-held ticket for exactly the declared
    // size and type; `uploadUrl: null` (bytes already stored) passes through.
    if (/^\/api\/v1\/skills\/[^/]+\/working\/upload$/.test(path) && typeof record.uploadUrl === "string") {
      const answer = z
        .object({ uploadUrl: z.string(), headers: z.record(z.string(), z.string()), expiresAt: z.string() })
        .parse(record);
      const input = z
        .object({ bytes: number.positive().max(STORE_SKILL_LIMITS.binaryBytes), contentType: z.string() })
        .parse(body);
      const headers = Object.entries(answer.headers);
      if (
        headers.length > 1 ||
        headers.some(([name, value]) => name.toLowerCase() !== "content-type" || value !== input.contentType)
      )
        throw new Error("Unexpected upload header");
      const uploadUrl = ticket(
        {
          url: answer.uploadUrl,
          method: "PUT",
          size: input.bytes,
          maximum: input.bytes,
          contentType: input.contentType,
          expires: Date.parse(answer.expiresAt),
        },
        true,
      );
      return result(200, { ...record, uploadUrl });
    }
    if (record.upload && /\/(?:attachments|imports|skill-imports)$/.test(path)) {
      const upload = z
        .object({
          url: z.string(),
          expiresAt: z.string(),
          headers: z.record(z.string(), z.string()).optional(),
        })
        .parse(record.upload);
      const input = z
        .object({ size: number.optional(), bytes: number.optional(), contentType: z.string().optional() })
        .parse(body);
      const size = number
        .positive()
        .max(maxPendingUploads)
        .parse(input.size ?? input.bytes);
      const contentType = input.contentType ?? "application/octet-stream";
      const headers = Object.entries(upload.headers ?? {});
      if (
        headers.some(([name, value]) => name.toLowerCase() !== "content-type" || value !== contentType) ||
        headers.length > 1
      )
        throw new Error("Unexpected upload header");
      if (path.endsWith("/attachments")) {
        const attached = z
          .object({ size: number, conversationId: z.string(), contentType: z.string() })
          .parse(record.attachment);
        if (
          attached.size !== size ||
          attached.contentType !== contentType ||
          attached.conversationId !== path.split("/")[4] ||
          headers.length !== 1
        )
          throw new Error("Upload mismatch");
      }
      const url = ticket({
        url: upload.url,
        method: "PUT",
        size,
        maximum: size,
        contentType,
        expires: Date.parse(upload.expiresAt),
      });
      return result(200, { ...record, upload: { ...(record.upload as object), url } });
    }
    return reply;
  }

  /**
   * Drops an upload's buffered chunks on every exit (finish, cancel, a refused write, expiry, close), zero-filled first:
   * dictation and meeting audio and key files stay in memory only for their request (ADR-0052). The renderer's base64
   * IPC strings cannot be wiped.
   */
  function releaseParts(stream: Stream) {
    if (stream.parts) {
      for (const part of stream.parts) part.fill(0);
      pendingBytes -= stream.input.size ?? 0;
      stream.parts = undefined;
    }
  }
  function end(id: string) {
    const stream = streams.get(id);
    if (!stream) return;
    streams.delete(id);
    clearTimeout(stream.expire);
    stream.cancel.abort();
    stream.release?.();
    stream.release = undefined;
    void stream.reader?.cancel().catch(() => {});
    releaseParts(stream);
    stream.rest = undefined;
  }

  function pull(stream: Stream) {
    const part = stream.rest!;
    const piece = part.subarray(0, WORKSPACE_CHUNK_BYTES);
    stream.rest = part.length > piece.byteLength ? part.subarray(piece.byteLength) : undefined;
    return result(200, { bytes: Buffer.from(piece).toString("base64"), done: false });
  }
  // Only these four legs are available for a session file. The renderer supplies
  // the original versioned link request, never a redemption URL, range or header.
  async function artifactRequest<T>(
    stream: Stream,
    leg: "list" | "issue" | "read" | "validate",
    consume: (response: Response, active: () => boolean) => Promise<T>,
  ): Promise<T> {
    const { path, body } = stream.input;
    let target =
      leg === "issue"
        ? path
        : leg === "list"
          ? path.split("/").slice(0, 6).join("/")
          : stream.artifact?.link.url;
    if (leg === "validate") {
      if (!target?.startsWith("/api/v1/work-artifacts/redeem?")) throw new Error("File unavailable");
      target = target.replace("/redeem?", "/validate?");
    }
    const method = leg === "issue" ? "POST" : "GET";
    if (!target || !workspaceOperation(method, target)?.primary || !stream.active())
      throw new Error("File unavailable");
    return privateTransferRequest(stream, target, method, consume, {
      validate: leg === "validate",
      ...(method === "POST" ? { json: body } : {}),
    });
  }

  async function privateTransferRequest<T>(
    stream: Stream,
    target: string,
    method: "GET" | "POST",
    consume: (response: Response, active: () => boolean) => Promise<T>,
    options: { validate?: boolean; json?: unknown; receipt?: string } = {},
  ): Promise<T> {
    const { validate, receipt } = options;
    const op = workspaceOperation(method, target);
    if (!op?.primary || !stream.active()) throw new Error("File unavailable");
    const form = receipt !== undefined;
    if (form && !(op.transfer === "archive" && method === "POST" && target.endsWith("/download")))
      throw new Error("File unavailable");
    const signal = AbortSignal.any([stream.cancel.signal, AbortSignal.timeout(form ? 5 * 60_000 : 15_000)]);
    const active = () => !signal.aborted && stream.active();
    const permit = { url: network.api + target, method, active };
    network.pending.add(permit);
    let response: Response | undefined;
    try {
      response = await network.session.fetch(permit.url, {
        method,
        headers: {
          "x-ocw-workspace": "installed",
          "x-ocw-client": "desktop",
          "x-ocw-viewer": owner,
          ...(method === "POST"
            ? { "content-type": form ? "application/x-www-form-urlencoded" : "application/json" }
            : {}),
        },
        ...(method === "POST" ? { body: form ? "receipt=" + receipt : JSON.stringify(options.json) } : {}),
        credentials: "include",
        redirect: "error",
        cache: "no-store",
        referrerPolicy: "no-referrer",
        signal,
      });
      if (
        !active() ||
        response.redirected ||
        (response.url && response.url !== permit.url) ||
        response.status !== (validate ? 204 : 200) ||
        !privateArtifactReply(response)
      )
        throw new Error("File unavailable");
      const value = await consume(response, active);
      if (!active()) throw new Error("File unavailable");
      return value;
    } finally {
      network.pending.delete(permit);
      void response?.body?.cancel().catch(() => {});
    }
  }

  // Main obtains fresh metadata from the exact owner session. The only value
  // returned to the renderer at open is the common save-only stream metadata.
  async function readyArchive(stream: Stream) {
    const path = stream.input.path;
    const ready = await privateTransferRequest(stream, path, "GET", async (response, active) =>
      PersonalExportStatus.parse(await network.readJson(response, active, 4096)),
    );
    if (
      ready.status !== "ready" ||
      ready.id !== path.split("/").at(-1) ||
      ready.requiresOriginalSession ||
      Date.parse(ready.expiresAt) <= Date.now()
    )
      throw new Error("Copy unavailable");
    return ready;
  }

  async function prepareArchive(stream: Stream) {
    const ready = await readyArchive(stream);
    if (ready.transfer === "claimed" || ready.transfer === "started") return result(409);
    stream.declared = ready.bytes;
    stream.archive = ready;
    stream.saveable = true;
    const active = stream.active;
    const deadline = Date.parse(ready.expiresAt);
    stream.active = () => active() && Date.now() < deadline;
    return result(200, { type: "application/zip", noStore: true });
  }

  // The one-use receipt is requested after the save dialog. No archive
  // chunks, form fields or local filenames travel back over IPC.
  async function writeArchive(stream: Stream, archive: NonNullable<Stream["archive"]>, file: FileHandle) {
    const path = stream.input.path;
    const ticket = await privateTransferRequest(
      stream,
      path + "/receipt",
      "POST",
      async (response, active) => PersonalExportReceipt.parse(await network.readJson(response, active, 1024)),
      { json: {} },
    );
    if (Date.parse(ticket.expiresAt) <= Date.now()) throw new Error("Copy unavailable");
    await privateTransferRequest(
      stream,
      path + "/download",
      "POST",
      async (response, active) => {
        const headers = response.headers;
        if (
          !response.body ||
          headers.get("content-type") !== "application/zip" ||
          headers.get("content-disposition") !== 'attachment; filename="personal-data.zip"' ||
          headers.get("content-length") !== String(archive.bytes) ||
          headers.get("x-content-type-options") !== "nosniff" ||
          headers.get("accept-ranges") !== "none" ||
          headers.has("content-range") ||
          headers.has("content-encoding") ||
          headers.has("location")
        )
          throw new Error("Copy unavailable");
        const reader = response.body.getReader();
        const hash = createHash("sha256");
        try {
          while (active()) {
            const chunk = await reader.read();
            if (!active()) throw new Error("Copy unavailable");
            if (chunk.done) break;
            stream.size += chunk.value.byteLength;
            if (stream.size > archive.bytes || stream.size > stream.maximum)
              throw new Error("Copy unavailable");
            hash.update(chunk.value);
            await file.writeFile(chunk.value);
          }
          if (stream.size !== archive.bytes || hash.digest("hex") !== archive.sha256)
            throw new Error("Copy unavailable");
        } finally {
          void reader.cancel().catch(() => {});
        }
      },
      { receipt: ticket.receipt },
    );
  }

  async function prepareArtifact(stream: Stream) {
    const { id, path, body } = stream.input;
    const request = SessionArtifactLinkRequest.parse(body);
    if (Buffer.byteLength(JSON.stringify(body)) > 1024) return result(400);
    const list = await artifactRequest(stream, "list", async (response, active) =>
      SessionArtifactList.parse(await network.readJson(response, active, 2 * 1024 * 1024)),
    );
    const matches = list.items.filter((entry) => entry.artifactId === path.split("/")[6]);
    const item = matches[0];
    const download = request.action === "download";
    if (
      list.sharing ||
      matches.length !== 1 ||
      !item ||
      item.version !== request.version ||
      Date.parse(item.expiresAt) <= Date.now() ||
      (download && !item.canDownload) ||
      sessionArtifactContentType(item.filename) !== item.contentType
    )
      return result(403);
    const link = await artifactRequest(stream, "issue", async (response, active) =>
      SessionArtifactLink.parse(await network.readJson(response, active, 1024)),
    );
    const deadline = Date.parse(link.expiresAt);
    const now = Date.now();
    if (
      !stream.active() ||
      deadline <= now ||
      deadline > now + 60_000 ||
      deadline > Date.parse(item.expiresAt)
    )
      return result(403);
    const current = stream.active;
    stream.active = () => current() && Date.now() < deadline;
    clearTimeout(stream.expire);
    stream.expire = setTimeout(() => end(id), deadline - now);
    stream.expire.unref();
    // Match workspaceFetch's local basename rule, starting from trusted metadata.
    const cleaned = item.filename
      .trim()
      .replace(/[\\/:*?"<>|\p{Cc}\p{Cf}]/gu, "_")
      .replace(/^\.+|\.+$/g, "");
    const name = cleaned && cleaned.length <= 180 ? cleaned : "download";
    stream.artifact = { item, link, action: request.action, name };
    stream.saveable = download;
    if (download) stream.declared = item.sizeBytes;
    return result(200, { type: download ? "application/octet-stream" : "text/plain", noStore: true });
  }

  function artifactBytes(stream: Stream, artifact: Artifact) {
    return artifactRequest(stream, "read", async (response, active) => {
      const preview = artifact.action === "preview";
      const { headers } = response;
      const length = headers.get("content-length") ?? "";
      const type = headers.get("content-type")?.toLowerCase();
      const disposition = headers.get("content-disposition")?.toLowerCase();
      const size = Number(length);
      if (
        !response.body ||
        headers.has("content-encoding") ||
        !/^(0|[1-9]\d*)$/.test(length) ||
        headers.has("content-range") ||
        (preview
          ? size > 4096 || type !== "text/plain; charset=utf-8" || disposition !== "inline"
          : size !== artifact.item.sizeBytes ||
            type !== "application/octet-stream" ||
            !disposition?.startsWith("attachment;"))
      )
        throw new Error("Invalid file response");
      const reader = response.body.getReader();
      const bytes = Buffer.alloc(size);
      let written = 0;
      try {
        while (active()) {
          const part = await reader.read();
          if (!active()) break;
          if (part.done) {
            if (written === size) return bytes;
            break;
          }
          if (!part.value.length || written + part.value.length > size) break;
          bytes.set(part.value, written);
          written += part.value.length;
        }
        throw new Error("Incomplete file");
      } catch (error) {
        bytes.fill(0);
        throw error;
      } finally {
        void reader.cancel().catch(() => {});
      }
    });
  }

  async function read(stream: Stream) {
    if (stream.artifact) {
      if (stream.artifact.action !== "preview") return result(403);
      if (!stream.artifact.previewRead) {
        const bytes = await artifactBytes(stream, stream.artifact);
        try {
          if (!stream.active()) return result(403);
          stream.artifact.previewRead = true;
          if (bytes.length) return result(200, { bytes: bytes.toString("base64"), done: false });
        } finally {
          bytes.fill(0);
        }
      }
      end(stream.input.id);
      return result(200, { done: true });
    }
    if (stream.archive || stream.input.textVersion !== undefined) return result(403);
    stream.saveable = false;
    if (stream.rest?.length) return pull(stream);
    if (!stream.reader) return result(409);
    const chunk = await stream.reader.read();
    if (!stream.active()) return result(403);
    if (chunk.done) {
      if (stream.declared !== undefined && stream.declared !== stream.size) return result(502);
      end(stream.input.id);
      return result(200, { done: true });
    }
    stream.size += chunk.value.length;
    if (stream.size > stream.maximum) return result(413);
    stream.rest = chunk.value;
    return pull(stream);
  }

  // Only the two existing text-file GET operations can be saved as text.
  // Parse the original response, check identity and version, and expose no
  // general JSON-to-file or renderer-provided content command.
  async function prepareText(stream: Stream, kind: "memory" | "skill", response: Response) {
    const data = await network.readJson(response, stream.active, 2 * 1024 * 1024);
    if (!stream.active()) return result(403);
    const { path, textVersion } = stream.input;
    const address = new URL(path, network.api);
    let bytes: Uint8Array;
    if (kind === "memory") {
      const file = MemoryFile.parse(data);
      if (
        file.scopeId !== address.pathname.split("/")[5] ||
        file.path !== address.searchParams.get("path") ||
        file.version !== textVersion ||
        !file.viewerCan.includes("read")
      )
        return result(412);
      bytes = new TextEncoder().encode(file.content);
      if (bytes.byteLength !== file.bytes) return result(412);
    } else {
      const file = SkillFileContentView.parse(data);
      if (
        file.kind !== "text" ||
        file.text === undefined ||
        file.sha256 !== textVersion ||
        file.path !== decodeURIComponent(address.pathname.split("/").slice(8).join("/")) ||
        file.offset ||
        file.nextOffset !== undefined
      )
        return result(412);
      bytes = new TextEncoder().encode(file.text);
      if (bytes.byteLength !== file.bytes || createHash("sha256").update(bytes).digest("hex") !== textVersion)
        return result(412);
    }
    if (bytes.byteLength > stream.maximum) return result(413);
    stream.declared = bytes.byteLength;
    stream.reader = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }).getReader();
    stream.saveable = true;
    return result(200, { type: "text/plain", noStore: true });
  }

  async function send(stream: Stream, bytes?: Uint8Array<ArrayBuffer>): Promise<WorkspaceReply> {
    const { method, path, body, id } = stream.input;
    const grant = stream.grant;
    const operation = grant ? null : workspaceOperation(method, path);
    if (!grant && !operation?.transfer && !operation?.textDownload && !operation?.raw) return result(403);
    if (grant && grant.expires <= Date.now()) return result(403);
    if (operation?.transfer === "artifact") return prepareArtifact(stream);
    if (operation?.transfer === "archive") return prepareArchive(stream);
    const object = grant && !grant.memberLink;
    if (object && !storage) {
      storage = network.objects();
      isolateStorage(storage, objectPermits);
    }
    const url = grant?.url ?? network.api + path;
    const pending = object ? objectPermits : network.pending;
    const permit = { url, method, active: stream.active };
    pending.add(permit);
    stream.release = () => pending.delete(permit);
    const raw = operation?.raw;
    const type =
      grant?.contentType ??
      (raw ? stream.input.contentType : undefined) ??
      (bytes ? "application/octet-stream" : body !== undefined ? "application/json" : undefined);
    const headers: Record<string, string> = object
      ? {}
      : {
          "x-ocw-workspace": "installed",
          "x-ocw-client": "desktop",
          "x-ocw-viewer": owner,
          // Validated against the operation's own header schemas when the stream opened.
          ...(raw ? stream.input.headers : {}),
          ...(raw && stream.input.confirmation !== undefined
            ? { [PRIVATE_CONFIRMATION_HEADER]: stream.input.confirmation }
            : {}),
        };
    if (type) headers["content-type"] = type;
    const payload = bytes ?? (body !== undefined ? JSON.stringify(body) : undefined);
    const response = await (object ? storage! : network.session).fetch(url, {
      method,
      headers,
      ...(payload === undefined ? {} : { body: payload }),
      credentials: object ? "omit" : "include",
      redirect: "error",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      signal: stream.cancel.signal,
    });
    const refuse = (status: number) => {
      void response.body?.cancel().catch(() => {});
      return result(status);
    };
    if (!stream.active()) return refuse(403);
    if (
      response.redirected ||
      (response.url && response.url !== url) ||
      (response.status >= 300 && response.status < 400)
    )
      return refuse(502);
    // ADR-0116: a raw member upload answers with the API's own JSON or its standard error, then ends.
    if (raw) {
      const reply = !response.ok
        ? ((await network.forwardError?.(response, stream.active)) ?? refuse(response.status))
        : response.status === 200
          ? result(200, await network.readJson(response, stream.active, stream.maximum))
          : refuse(502);
      const live = stream.active();
      end(id);
      return live ? reply : result(403);
    }
    if (!response.ok) return refuse(response.status);
    if (grant?.method === "PUT") {
      end(id);
      return refuse(200);
    }
    if (!response.body || ![200, 202].includes(response.status)) return refuse(502);
    if (operation?.textDownload)
      return response.status === 200 ? prepareText(stream, operation.textDownload, response) : refuse(502);
    const noStore = /\bno-store\b/i.test(response.headers.get("cache-control") ?? "");
    if (grant?.memberLink && (!noStore || response.status !== 200)) return refuse(502);
    const mime =
      response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "application/octet-stream";
    if (!media.test(mime)) return refuse(502);
    const length = response.headers.get("content-length");
    if (length !== null && !response.headers.get("content-encoding")) {
      if (!/^\d+$/.test(length)) return refuse(502);
      if (Number(length) > stream.maximum) return refuse(413);
      if (operation?.transfer !== "private" && operation?.transfer !== "sandbox")
        stream.declared = Number(length);
    }
    const exported = operation?.transfer === "export" ? ConversationExport.parse(body) : null;
    stream.saveable =
      response.status === 200 &&
      (grant?.method === "GET" ||
        operation?.transfer === "file" ||
        (operation?.transfer === "zip" && mime === "application/zip") ||
        (operation?.transfer === "csv" && mime === "text/csv") ||
        (exported?.destination === "download" && mime === exportContentType(exported.format).split(";")[0]));
    if ((operation?.transfer === "private" || operation?.transfer === "turn") && !noStore) return refuse(502);
    if (operation?.transfer === "private" || operation?.transfer === "sandbox") {
      const data = operation.reply.parse(await network.readJson(response, stream.active, stream.maximum));
      if (!stream.active()) return result(403);
      stream.rest = Buffer.from(JSON.stringify(data));
      stream.reader = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      }).getReader();
    } else {
      stream.reader = response.body.getReader();
    }
    return result(response.status, { type: mime, noStore });
  }

  // The renderer can suggest a basename but cannot choose or observe a path.
  // A successful local selection publishes a complete new file exactly once.
  async function save(stream: Stream, name: string, expectedBytes?: number) {
    const { artifact, archive, reader } = stream;
    if (!stream.saveable || !network.chooseSave || (!artifact && !archive && !reader)) return result(403);
    if (archive && (name !== "personal-data.zip" || expectedBytes !== archive.bytes)) return result(403);
    if (
      artifact &&
      (artifact.action !== "download" || artifact.name !== name || expectedBytes !== artifact.item.sizeBytes)
    )
      return result(403);
    if (saving) return result(409);
    saving = true;
    stream.saveable = false;
    try {
      const selected = await network.chooseSave(artifact?.name ?? name);
      if (!stream.active()) return result(403);
      // Only a dismissed artifact picker resets the control without an error.
      // A busy transfer still reports a conflict and a lost lease still refuses.
      if (!selected) return result(artifact ? 205 : 409);
      const draft = join(dirname(selected), `.ocw-save-${randomUUID()}`);
      const file = await open(draft, "wx", 0o600);
      try {
        try {
          if (archive) {
            await writeArchive(stream, archive, file);
          } else if (artifact) {
            const bytes = await artifactBytes(stream, artifact);
            try {
              if (!stream.active()) return result(403);
              stream.size = bytes.length;
              await file.writeFile(bytes);
            } finally {
              bytes.fill(0);
            }
          } else
            while (stream.active()) {
              const next = await reader!.read();
              if (!stream.active()) return result(403);
              if (next.done) break;
              stream.size += next.value.byteLength;
              if (stream.size > stream.maximum) return result(413);
              if (expectedBytes !== undefined && stream.size > expectedBytes) return result(502);
              await file.writeFile(next.value);
            }
        } finally {
          await file.close();
        }
        if (!stream.active()) return result(403);
        if (stream.declared !== undefined && stream.declared !== stream.size) return result(502);
        if (expectedBytes !== undefined && stream.size !== expectedBytes) return result(502);
        // Recheck the same issued link after writing, including a revocation or
        // expiry during the dialog or any pending file operation.
        if (artifact) {
          await artifactRequest(stream, "validate", async ({ body, headers }) => {
            if (
              body ||
              headers.has("content-range") ||
              headers.has("content-encoding") ||
              (headers.get("content-length") ?? "0") !== "0"
            )
              throw new Error("File unavailable");
          });
          if (!stream.active()) return result(403);
        }
        if (archive) {
          const current = await readyArchive(stream);
          if (
            !stream.active() ||
            current.bytes !== archive.bytes ||
            current.sha256 !== archive.sha256 ||
            current.expiresAt !== archive.expiresAt ||
            current.transfer === "failed" ||
            current.transfer === "disconnected"
          )
            return result(403);
        }
        // Same-directory and no overwrite. Nothing can replace the lease between
        // the last active check and publication.
        linkSync(draft, selected);
        return result(200);
      } finally {
        await unlink(draft);
      }
    } catch {
      return result(stream.active() ? 502 : 403);
    } finally {
      saving = false;
      if (streams.get(stream.input.id) === stream) end(stream.input.id);
    }
  }

  async function handle(
    step: WorkspaceTransferStep,
    live: () => boolean,
    primary: () => boolean,
  ): Promise<WorkspaceReply> {
    const { id } = step;
    if (closed || !live()) return result(403);
    const original = streams.get(id)?.input;
    if (original && workspaceOperation(original.method, original.path)?.primary && !primary())
      return result(403);
    if (step.op === "cancel") {
      end(id);
      return result(200);
    }
    let stream = streams.get(id);
    if (step.op === "open") {
      if (stream) return result(409);
      if (streams.size >= maxActive) return result(429);
      const grant = grants.get(step.path);
      const operation = grant ? null : workspaceOperation(step.method, step.path);
      const raw = operation?.raw;
      const kind = operation?.transfer ?? operation?.textDownload ?? (raw ? "raw" : undefined);
      // Only a raw upload names its content type, proof and fixed extra headers.
      if (
        raw
          ? step.method !== "POST" ||
            step.size === undefined ||
            step.size < 1 ||
            step.size > raw.maxBytes ||
            "body" in step ||
            !raw.types.includes(step.contentType ?? "") ||
            (step.confirmation !== undefined && !raw.confirmation) ||
            !z.strictObject(raw.headers ?? {}).safeParse(step.headers ?? {}).success
          : step.contentType !== undefined || step.confirmation !== undefined || step.headers !== undefined
      )
        return result(400);
      if (
        kind === "archive" &&
        (!primary() || step.method !== "GET" || operation?.reply !== PersonalExportStatus)
      )
        return result(403);
      if (
        kind === "artifact" &&
        (!primary() || step.method !== "POST" || operation?.reply !== SessionArtifactLink)
      )
        return result(403);
      if (
        operation?.textDownload
          ? typeof step.textVersion !== (operation.textDownload === "memory" ? "number" : "string")
          : step.textVersion !== undefined
      )
        return result(403);
      if (grant) {
        if (
          step.method !== grant.method ||
          step.size !== grant.size ||
          "body" in step ||
          grant.expires <= Date.now()
        )
          return result(403);
        grants.delete(step.path);
      } else {
        if (!kind || operation?.scope !== "member") return result(403);
        if (kind === "sandbox") {
          if (step.size === undefined || step.size > SANDBOX_LIMITS.uploadMaxBytes || "body" in step)
            return result(400);
        } else if (kind !== "raw") {
          if (
            step.size !== undefined ||
            !WorkspaceRequest.safeParse({
              method: step.method,
              path: step.path,
              viewer,
              ...("body" in step ? { body: step.body, contentType: "application/json" } : {}),
            }).success
          )
            return result(400);
        }
      }
      const cancel = new AbortController();
      const expire = setTimeout(() => end(id), 5 * 60_000);
      expire.unref();
      stream = {
        input: step,
        grant,
        cancel,
        expire,
        busy: false,
        size: 0,
        maximum: grant?.maximum ?? limits[kind!],
        active: () =>
          !closed &&
          !cancel.signal.aborted &&
          live() &&
          (!operation?.primary || primary()) &&
          streams.get(id)?.cancel === cancel,
      };
      streams.set(id, stream);
      if (step.size !== undefined) {
        if (step.size + pendingBytes > maxPendingUploads) {
          end(id);
          return result(429);
        }
        pendingBytes += step.size;
        stream.parts = [];
        return result(200);
      }
    }
    if (!stream?.active()) return result(403);
    if (stream.busy) return result(409);
    stream.busy = true;
    let response: WorkspaceReply;
    try {
      if (step.op === "open") response = await send(stream);
      else if (step.op === "read") response = await read(stream);
      else if (step.op === "save") response = await save(stream, step.name, step.expectedBytes);
      else if (!stream.parts || stream.input.size === undefined) response = result(409);
      else if (step.op === "write") {
        const part = Buffer.from(step.bytes, "base64");
        if (
          !part.byteLength ||
          part.byteLength > WORKSPACE_CHUNK_BYTES ||
          stream.size + part.byteLength > stream.input.size ||
          part.toString("base64") !== step.bytes
        ) {
          part.fill(0);
          response = result(413);
        } else {
          stream.size += part.byteLength;
          stream.parts.push(part);
          response = result(200);
        }
      } else if (stream.input.size !== stream.size) response = result(400);
      else {
        const data = Buffer.concat(stream.parts, stream.size);
        const raw = !stream.grant && !!workspaceOperation(stream.input.method, stream.input.path)?.raw;
        if (raw) for (const part of stream.parts) part.fill(0);
        stream.parts.length = 0;
        try {
          response = await send(stream, data);
        } finally {
          // Audio and key exports stay in memory only, and only for this request (ADR-0052).
          if (raw) data.fill(0);
        }
        releaseParts(stream);
        stream.size = 0;
      }
    } catch {
      response = result(stream.active() ? 502 : 403);
    } finally {
      stream.busy = false;
    }
    if (response.status >= 400 && streams.get(id) === stream) end(id);
    return response;
  }

  function close() {
    closed = true;
    grants.clear();
    for (const id of streams.keys()) end(id);
    objectPermits.clear();
    if (storage) {
      void storage.closeAllConnections().catch(() => {});
      void storage.clearStorageData().catch(() => {});
      storage = undefined;
    }
  }
  return { owner, project, handle, close };
}
