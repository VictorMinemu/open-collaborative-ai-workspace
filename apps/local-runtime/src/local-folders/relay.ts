import { setTimeout as delay } from "node:timers/promises";
import {
  BOT_FILE_LIMITS,
  canonicalJson,
  FolderGeneration,
  type FolderTransfer,
  FolderTransferStatus,
  Id,
  sameFolderGeneration,
} from "@ocw/contracts";
import { readPrivateImage, savePrivateImage } from "./capture.js";
import type { FolderConnection } from "./commands.js";
import { reserveSpace } from "./journal.js";
import { FolderFault, sha256 } from "./native.js";
import { privateDirectory } from "./state.js";

export interface FolderRelay extends FolderConnection {
  serverUrl: string;
  jwt: () => Promise<string>;
  fetcher?: (url: URL, options: RequestInit) => Promise<Response>;
  deadlineMs?: number;
}
export type ImageTarget = Pick<
  FolderTransfer,
  | "generation"
  | "revision"
  | "reviewRevision"
  | "direction"
  | "purpose"
  | "operationId"
  | "manifestSha256"
  | "sha256"
  | "bytes"
> & { dir: string; file: string };

function destination(origin: string, id: string) {
  const u = new URL(origin);
  if (
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    (u.protocol !== "https:" &&
      !(u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)))
  )
    throw new FolderFault("invalid");
  u.pathname = u.pathname.replace(/\/$/, "") + "/api/v1/runtime/local-folders/transfers/" + Id.parse(id);
  return u;
}
function assertBytes(bytes: Buffer, i: Pick<ImageTarget, "bytes" | "sha256">) {
  if (bytes.length !== i.bytes || sha256(bytes) !== i.sha256) throw new FolderFault("stale");
}
async function receive(response: Response, t: FolderTransfer, touch: () => void, current: () => boolean) {
  if (
    !response.body ||
    response.headers.get("content-type") !== "application/octet-stream" ||
    response.headers.has("content-encoding") ||
    response.headers.get("content-length") !== String(t.bytes)
  ) {
    await response.body?.cancel();
    throw new FolderFault("invalid");
  }
  const data = Buffer.alloc(t.bytes);
  let count = 0;
  for await (const chunk of response.body) {
    if (!current()) throw new FolderFault("offline");
    if (count + chunk.byteLength > t.bytes) throw new FolderFault("limit");
    data.set(chunk, count);
    count += chunk.byteLength;
    touch();
  }
  if (count !== t.bytes) throw new FolderFault("io");
  assertBytes(data, t);
  return data;
}
/** The relay never removes the sender's sealed file. Only the caller can
 * interpret the recipient's separate, generation-bound staging or handoff proof. */
export async function transferImage(link: FolderRelay, target: ImageTarget): Promise<FolderTransfer> {
  const { operationId, generation, dir, file } = target;
  FolderGeneration.parse(generation);
  const url = destination(link.serverUrl, operationId);
  if (!/^[a-z0-9-]+\.image$/.test(file)) throw new FolderFault("invalid");
  const deadline = Date.now() + Math.min(120000, link.deadlineMs ?? 120000);
  const check = () => {
    if (!link.current()) throw new FolderFault("offline");
    if (Date.now() >= deadline) throw new FolderFault("expired");
  };
  const scope = { generation, ...(target.reviewRevision ? { reviewRevision: target.reviewRevision } : {}) };
  let previous: string | undefined, object: string | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    check();
    const input = {
      ...scope,
      ...(previous ? { previous } : {}),
    };
    const parsed = FolderTransferStatus.safeParse(
      await link.request("transfers/" + operationId + "/prepare", input),
    );
    if (!parsed.success) throw new FolderFault("invalid");
    const { state, transfer: t } = parsed.data;
    if (
      t.operationId !== operationId ||
      !sameFolderGeneration(generation, t.generation) ||
      t.revision !== target.revision ||
      t.reviewRevision !== target.reviewRevision ||
      t.purpose !== target.purpose ||
      t.direction !== target.direction ||
      t.sha256 !== target.sha256 ||
      t.manifestSha256 !== target.manifestSha256 ||
      t.bytes !== target.bytes ||
      (target.direction === "download" && object && object !== t.objectId)
    )
      throw new FolderFault("stale");
    check();
    const upload = t.direction === "upload";
    object = t.objectId;
    if (state === "busy") {
      await delay(Math.min(250 * (attempt + 1), Math.max(0, deadline - Date.now())));
      continue;
    }
    if (state === "ready" && t.claimId === previous) throw new FolderFault("stale");
    previous = t.claimId;
    let body: Buffer | undefined;
    if (upload) {
      body = await readPrivateImage(dir, file);
      assertBytes(body, target);
      if (state === "complete") return t;
    } else {
      try {
        const retained = await readPrivateImage(dir, file);
        assertBytes(retained, target);
        if (state === "complete") return t;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        await reserveSpace(await privateDirectory(dir), t.bytes + 4096);
      }
      if (state === "complete") continue;
    }
    const until = Math.min(deadline, Date.parse(t.expiresAt));
    if (Date.now() >= until) throw new FolderFault("expired");
    const jwt = await link.jwt();
    check();
    if (!jwt || Date.now() >= until) throw new FolderFault("expired");
    const abort = new AbortController();
    let idle: NodeJS.Timeout | undefined;
    const touch = () => {
      clearTimeout(idle);
      idle = setTimeout(() => abort.abort(), BOT_FILE_LIMITS.transferIdleMs);
    };
    const timer = setTimeout(() => abort.abort(), Math.max(0, until - Date.now()));
    touch();
    try {
      const response = await (link.fetcher ?? fetch)(url, {
        method: upload ? "PUT" : "GET",
        credentials: "omit",
        redirect: "error",
        signal: abort.signal,
        headers: {
          authorization: "Bearer " + jwt,
          "x-ocw-folder-link": link.linkId,
          "x-ocw-folder-claim": t.claimId,
          "x-ocw-folder-digest": sha256(canonicalJson(t)),
          ...(upload
            ? { "content-type": "application/octet-stream", "content-length": String(t.bytes) }
            : {}),
        },
        ...(body ? { body: new Uint8Array(body.buffer, body.byteOffset, body.byteLength) } : {}),
      });
      if (response.status !== 200 || response.redirected) {
        await response.body?.cancel();
        throw new FolderFault(response.status === 503 ? "busy" : "denied");
      }
      if (upload) await response.body?.cancel();
      else {
        const bytes = await receive(response, t, touch, link.current);
        check();
        if (abort.signal.aborted || Date.now() >= until) throw new FolderFault("expired");
        await savePrivateImage(dir, file, bytes);
        // The last body byte can arrive before the API records stream completion.
        // Do not stage, review or acknowledge an unsettled claim. Never rotate
        // a completed download while checking this race.
        let complete = false;
        for (let poll = 0; poll < 5; poll++) {
          check();
          const status = FolderTransferStatus.parse(
            await link.request("transfers/" + operationId + "/prepare", scope),
          );
          if (canonicalJson(status.transfer) !== canonicalJson(t)) throw new FolderFault("stale");
          if (status.state === "complete") {
            complete = true;
            break;
          }
          if (status.state !== "busy") throw new FolderFault("stale");
          await delay(50 * 2 ** poll);
        }
        if (!complete) throw new FolderFault("busy");
      }
      check();
      if (abort.signal.aborted || Date.now() >= until) throw new FolderFault("expired");
      return t;
    } catch (e) {
      if (e instanceof FolderFault && e.code !== "io" && e.code !== "busy") throw e;
      if (attempt === 2) throw new FolderFault("io");
      if (e instanceof FolderFault && e.code === "busy") previous = undefined;
    } finally {
      clearTimeout(timer);
      clearTimeout(idle);
    }
  }
  throw new FolderFault("busy");
}
