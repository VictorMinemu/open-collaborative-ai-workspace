import {
  Id,
  INSTALLED_WORKSPACE_ORIGIN,
  WORKSPACE_CHUNK_BYTES,
  type WorkspaceReply,
  WorkspaceTransferChunk,
  WorkspaceTransferMetadata,
  WorkspaceTransferRequest,
  type WorkspaceTransferStep,
  workspaceOperation,
} from "@ocw/contracts";

import { useEffect, useState } from "react";
import { getRuntimeConfig } from "./config";

const unavailable = () => new Error("Transfer unavailable");
const objectRef = /^(?:ocw-transfer:\/\/object|https:\/\/object\.invalid)\/([a-f0-9-]+)$/i;
export function installedTransfer() {
  return !!getRuntimeConfig().workspace;
}

/** Only an exact download of the requested attachment can use the member's API session.
 * All object-store links remain credential-free. The installed client gets an opaque handle. */
export function linkedFileRequest(path: string, url: string): RequestInit {
  const { apiUrl, workspace } = getRuntimeConfig();
  const id = /^\/api\/v1\/attachments\/([^/]+)\/link$/.exec(path)?.[1];
  if (
    !workspace &&
    Id.safeParse(id).success &&
    url === `${apiUrl}/api/v1/attachments/${id}/download?content=1`
  )
    return { credentials: "include", redirect: "error", cache: "no-store", referrerPolicy: "no-referrer" };
  return { credentials: "omit", referrerPolicy: "no-referrer" };
}

/**
 * The browser keeps its native fetch. An installed document can request an
 * exact member operation or consume an opaque grant once. No fetch options,
 * headers, cookies, locations or arbitrary destinations cross the bridge.
 */
export async function workspaceFetch(
  url: string,
  init: RequestInit = {},
  progress?: (fraction: number) => void,
  saveAs?: string | { name: string; textVersion?: number | string; expectedBytes?: number },
): Promise<Response> {
  const { workspace, apiUrl } = getRuntimeConfig();
  if (!workspace) return fetch(url, init);
  const viewer = workspace.viewer;
  if (!viewer || apiUrl !== INSTALLED_WORKSPACE_ORIGIN) throw unavailable();
  const signal = init.signal;
  signal?.throwIfAborted();
  const method = init.method ?? "GET";
  if (method !== "GET" && method !== "POST" && method !== "PUT") throw unavailable();
  const path = url.startsWith(`${apiUrl}/api/v1/`) ? url.slice(apiUrl.length) : url;
  const object = Id.safeParse(objectRef.exec(path)?.[1]).success;
  const rule = workspaceOperation(method, path);
  const target = typeof saveAs === "string" ? { name: saveAs } : saveAs;
  if (
    !(object
      ? method === "GET" || method === "PUT"
      : rule?.transfer || (rule?.textDownload && target?.textVersion !== undefined))
  )
    throw unavailable();
  const file = init.body instanceof Blob ? init.body : null;
  if (file && !((object && method === "PUT") || rule?.transfer === "sandbox")) throw unavailable();
  if (!file && init.body !== undefined && typeof init.body !== "string") throw unavailable();
  const id = crypto.randomUUID();
  const start: WorkspaceTransferStep = {
    op: "open",
    id,
    path,
    method,
    ...(target?.textVersion !== undefined ? { textVersion: target.textVersion } : {}),
    ...(file ? { size: file.size } : typeof init.body === "string" ? { body: JSON.parse(init.body) } : {}),
  };
  let done = false;
  const request = (body: WorkspaceTransferStep) =>
    workspace.request(
      WorkspaceTransferRequest.parse({ method: "POST", path: "/workspace/transfer", viewer, body }),
    );
  function release() {
    done = true;
    signal?.removeEventListener("abort", abort);
  }
  function abort() {
    if (done) return;
    release();
    void request({ op: "cancel", id }).catch(() => {});
  }
  async function call(step: WorkspaceTransferStep) {
    signal?.throwIfAborted();
    const answer = await request(step);
    signal?.throwIfAborted();
    return answer;
  }
  signal?.addEventListener("abort", abort, { once: true });
  try {
    let reply = await call(start);
    if (file && reply.status === 200) {
      for (let offset = 0; offset < file.size; offset += WORKSPACE_CHUNK_BYTES) {
        const block = new Uint8Array(await file.slice(offset, offset + WORKSPACE_CHUNK_BYTES).arrayBuffer());
        let data = "";
        for (let i = 0; i < block.length; i += 8192)
          data += String.fromCharCode(...block.subarray(i, i + 8192));
        reply = await call({ op: "write", id, bytes: btoa(data) });
        if (reply.status !== 200) break;
        progress?.((offset + block.byteLength) / file.size);
      }
      if (reply.status === 200) reply = await call({ op: "finish", id });
    }
    if (reply.status >= 400 || (method === "PUT" && reply.status === 200)) {
      release();
      return new Response(null, { status: reply.status });
    }
    if (reply.status !== 200 && reply.status !== 202) throw unavailable();
    const { type, noStore } = WorkspaceTransferMetadata.parse(reply.data);
    if (target && reply.status === 200) {
      // No renderer path is accepted. The user picks a destination in main.
      const name = target.name
        .trim()
        .replace(/[\\/:*?"<>|\p{Cc}\p{Cf}]/gu, "_")
        .replace(/^\.+|\.+$/g, "");
      const saved = await call({
        op: "save",
        id,
        name: name && name.length <= 180 ? name : "download",
        ...(target.expectedBytes !== undefined ? { expectedBytes: target.expectedBytes } : {}),
      });
      release();
      if (rule?.transfer === "artifact" && saved.status === 205 && saved.data === null)
        return new Response(null, { status: 205 });
      if (saved.status === 409) throw new DOMException("Download cancelled", "AbortError");
      if (saved.status !== 200) throw unavailable();
      return new Response(null, { status: 204 });
    }
    const stream = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          try {
            const part = await call({ op: "read", id });
            if (part.status !== 200) throw unavailable();
            const data = WorkspaceTransferChunk.parse(part.data);
            if (data.done) {
              release();
              controller.close();
            } else controller.enqueue(Uint8Array.from(atob(data.bytes), (ch) => ch.charCodeAt(0)));
          } catch {
            abort();
            controller.error(signal?.reason ?? unavailable());
          }
        },
        cancel: abort,
      },
      { highWaterMark: 0 },
    );
    return new Response(stream, {
      status: reply.status,
      headers: { "content-type": type, ...(noStore ? { "cache-control": "no-store" } : {}) },
    });
  } catch (error) {
    abort();
    if (signal?.aborted) signal.throwIfAborted();
    throw error;
  }
}

// Installed media is decoded via an inert local object URL. No directly
// navigable object-store URL is ever passed to a media or image element.
export async function installedObjectUrl(resource: string, signal: AbortSignal) {
  if (!installedTransfer()) throw unavailable();
  const response = await workspaceFetch(resource, { signal });
  if (response.status !== 200) throw unavailable();
  const blob = await response.blob();
  signal.throwIfAborted();
  const url = URL.createObjectURL(blob);
  return { url, release: () => URL.revokeObjectURL(url) };
}

export function useInstalledObjectUrl(resource?: string) {
  const installed = installedTransfer();
  const [current, setCurrent] = useState<{ resource: string; url?: string }>();
  useEffect(() => {
    if (!installed || !resource) return;
    const abort = new AbortController();
    let release: (() => void) | undefined;
    // React may synchronously retire an effect before its initial mount.
    queueMicrotask(() => {
      if (abort.signal.aborted) return;
      void installedObjectUrl(resource, abort.signal).then(
        (object) => {
          if (abort.signal.aborted) return object.release();
          release = object.release;
          setCurrent({ resource, url: object.url });
        },
        () => {
          if (!abort.signal.aborted) setCurrent({ resource });
        },
      );
    });
    return () => {
      abort.abort();
      release?.();
    };
  }, [installed, resource]);
  if (!installed) return { url: resource, failed: false };
  const active = resource && current?.resource === resource ? current : undefined;
  return { url: active?.url, failed: !!active && !active.url };
}

export async function uploadIssuedObject(
  url: string,
  file: Blob,
  signal: AbortSignal,
  progress: (fraction: number) => void,
) {
  const response = await workspaceFetch(url, { method: "PUT", body: file, signal }, progress);
  if (!response.ok) throw unavailable();
}

/**
 * ADR-0115: one of the fixed raw member uploads (dictation audio, meeting audio, key import file). The bytes go to
 * main in bounded chunks through the same steps as a sandbox upload; main sends them once with the operation's own
 * type, proof and fixed headers and answers with the API's JSON or its standard error. Nothing is kept here.
 */
export async function workspaceUpload(
  path: string,
  file: Blob,
  contentType: string,
  options: { signal?: AbortSignal; confirmation?: string; headers?: Record<string, string> } = {},
): Promise<WorkspaceReply> {
  const { workspace, apiUrl } = getRuntimeConfig();
  const viewer = workspace?.viewer;
  if (!workspace || !viewer || apiUrl !== INSTALLED_WORKSPACE_ORIGIN) throw unavailable();
  const { signal } = options;
  signal?.throwIfAborted();
  const id = crypto.randomUUID();
  const request = (body: WorkspaceTransferStep) =>
    workspace.request(
      WorkspaceTransferRequest.parse({ method: "POST", path: "/workspace/transfer", viewer, body }),
    );
  let done = false;
  const abort = () => {
    if (done) return;
    done = true;
    void request({ op: "cancel", id }).catch(() => {});
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    let reply = await request({
      op: "open",
      id,
      method: "POST",
      path,
      size: file.size,
      contentType,
      ...(options.confirmation !== undefined ? { confirmation: options.confirmation } : {}),
      ...(options.headers ? { headers: options.headers } : {}),
    });
    for (let offset = 0; reply.status === 200 && offset < file.size; offset += WORKSPACE_CHUNK_BYTES) {
      signal?.throwIfAborted();
      const block = new Uint8Array(await file.slice(offset, offset + WORKSPACE_CHUNK_BYTES).arrayBuffer());
      let data = "";
      for (let i = 0; i < block.length; i += 8192)
        data += String.fromCharCode(...block.subarray(i, i + 8192));
      block.fill(0);
      reply = await request({ op: "write", id, bytes: btoa(data) });
    }
    signal?.throwIfAborted();
    if (reply.status === 200) reply = await request({ op: "finish", id });
    signal?.throwIfAborted();
    done = true;
    return reply;
  } catch (error) {
    abort();
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}
