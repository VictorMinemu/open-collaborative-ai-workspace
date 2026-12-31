import { setTimeout } from "node:timers/promises";
import { AgentChannelApiDraftResponse, API_DRAFT_LIMITS } from "@ocw/contracts";
import type { Core } from "../../../core";
import { EgressRefusedError, egressFor, readCappedBytes } from "../../../lib/egress";
import { redirectHostOf, TEXTUAL } from "../../../lib/http-answer";
import { apiHostFindings } from "../../connectors";
import { draftRefusal, type MoreFiles } from "./openapi-parse";

const limits = API_DRAFT_LIMITS;
type Reach = Pick<Core, "env">;

/** A document is public. Never attach keys or follow a redirect to a different document. */
export async function fetchOpenApiDocument(
  core: Reach,
  url: string,
  { maxBytes, timeoutMs }: { maxBytes: number; timeoutMs: number } = {
    maxBytes: limits.specBytes,
    timeoutMs: limits.specMs,
  },
) {
  const unreachable = draftRefusal("spec_unreachable");
  if (apiHostFindings(url, core).length) return unreachable;
  try {
    const res = await egressFor(core.env).fetch(
      url,
      { method: "GET", headers: { accept: "application/json, application/yaml, text/yaml, */*;q=0.1" } },
      { privateAllow: [], requireHttps: true, maxBytes, timeoutMs },
    );
    if (!res.ok || !TEXTUAL.test(res.headers.get("content-type") ?? "")) {
      await res.body?.cancel();
      if (res.ok) return draftRefusal("unsupported_spec");
      if (res.status >= 300 && res.status < 400) {
        const redirectHost = redirectHostOf(res.headers.get("location"), new URL(url));
        const withHost = { ...unreachable, redirectHost };
        if (redirectHost && AgentChannelApiDraftResponse.safeParse(withHost).success)
          return { ...unreachable, redirectHost };
      }
      return unreachable;
    }
    const { bytes, truncated } = await readCappedBytes(res, maxBytes);
    return truncated ? draftRefusal("spec_too_large") : { status: "fetched" as const, bytes };
  } catch (err) {
    return err instanceof EgressRefusedError && err.code === "too_large"
      ? draftRefusal("spec_too_large")
      : unreachable;
  }
}

/**
 * The files a split document refers to (ADR-0204). Its author chose these addresses, so each one passes every check of
 * the document itself, and all of them share one allowance of bytes, hosts and time. One that fails is not in the answer.
 */
export function referredFiles(core: Reach, url: string, documentBytes: number): MoreFiles {
  const hosts = new Set([new URL(url).host]);
  let room = limits.specBytes - documentBytes;
  let until = 0;
  /** One that stalls never takes the time of the others; a busy server is asked once more. */
  const fetchFile = async (at: string) => {
    for (const pause of [0, limits.fileRetryMs]) {
      if (pause) await setTimeout(pause);
      const timeoutMs = Math.min(until - Date.now(), limits.fileMs);
      const maxBytes = Math.min(room, limits.fileBytes);
      if (timeoutMs <= 0 || maxBytes <= 0) return null;
      const file = await fetchOpenApiDocument(core, at, { maxBytes, timeoutMs });
      if (file.status === "fetched") return file.bytes;
      if (file.code !== "spec_unreachable" || "redirectHost" in file) return null;
    }
    return null;
  };
  return async (urls) => {
    until ||= Date.now() + limits.filesMs;
    const got = new Map<string, Uint8Array>();
    const queue = [...urls];
    const next = async () => {
      for (let at = queue.shift(); at !== undefined; at = queue.shift()) {
        const { host } = new URL(at);
        if (!hosts.has(host) && hosts.size >= limits.fileHosts) continue;
        hosts.add(host);
        const file = await fetchFile(at);
        if (!file || file.byteLength > room) continue;
        room -= file.byteLength;
        got.set(at, file);
      }
    };
    await Promise.all(Array.from({ length: limits.filesAtOnce }, next));
    return got;
  };
}

const reading = new Set<string>();
/**
 * Documents are held in memory while they are read: only a few at once in the whole installation, and one for each
 * person, so that nobody keeps everybody else out with a slow server.
 */
export async function withDocumentRoom<T>(userId: string, work: () => Promise<T>) {
  if (reading.has(userId) || reading.size >= limits.documentsAtOnce) return draftRefusal("parser_busy");
  reading.add(userId);
  try {
    return await work();
  } finally {
    reading.delete(userId);
  }
}
