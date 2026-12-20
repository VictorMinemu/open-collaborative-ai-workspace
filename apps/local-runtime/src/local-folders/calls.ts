import { randomUUID } from "node:crypto";
import {
  canonicalJson,
  decodeFolderText,
  type FolderCallClaim,
  type FolderCallResult,
  folderTextAllowed,
  FOLDER_LIMITS as L,
} from "@ocw/contracts";
import { sanitizeString } from "../sanitize.js";
import { enumerateFolder, readFolderFile } from "./boundary.js";
import { FolderFault, type FolderVolume, sha256 } from "./native.js";

type Page = { binding: string; offset: number; expires: number };

function snippet(text: string, start: number) {
  let excerpt = "",
    bytes = 0;
  for (const ch of text.slice(start, start + L.snippet + 1)) {
    bytes += Buffer.byteLength(ch);
    if (bytes > L.snippet) break;
    excerpt += ch;
  }
  return excerpt;
}

async function search(
  volume: FolderVolume,
  path: string,
  query: string,
  current: () => boolean,
): Promise<FolderCallResult> {
  const until = performance.now() + L.searchMs;
  const work = [path];
  const matches: { path: string; snippet: string }[] = [];
  const stop = () => {
    if (!current()) throw new FolderFault("stale");
    return performance.now() >= until;
  };
  let nodes = 0,
    bytes = 0,
    limited = false;
  visit: for (const parent of work) {
    if (stop() || nodes >= L.nodes || (parent && parent.split("/").length >= L.depth)) {
      limited = true;
      break;
    }
    let listing: Awaited<ReturnType<typeof enumerateFolder>>;
    try {
      listing = await enumerateFolder(volume, parent, L.nodes - nodes);
    } catch (error) {
      if (!(error instanceof FolderFault) || error.code !== "limit") throw error;
      limited = true;
      break;
    }
    nodes += listing.count;
    for (const item of listing.entries) {
      if (stop() || bytes >= L.scan) {
        limited = true;
        break visit;
      }
      if (item.directory) {
        work.push(item.path);
        continue;
      }
      let entry: Awaited<ReturnType<FolderVolume["read"]>>;
      try {
        entry = await volume.read(item.path, Math.min(L.file, L.scan - bytes));
      } catch (error) {
        if (!(error instanceof FolderFault) || error.code !== "limit") throw error;
        limited = true;
        continue;
      }
      bytes += entry.bytes.length;
      const text = decodeFolderText(entry.bytes);
      if (!text || sanitizeString(text, []) !== text) continue;
      const start = text.indexOf(query);
      if (start < 0) continue;
      const excerpt = snippet(text, start);
      if (!folderTextAllowed(excerpt, L.snippet)) continue;
      matches.push({ path: item.path, snippet: excerpt });
      if (matches.length >= L.matches) {
        limited = true;
        break visit;
      }
    }
  }
  return { kind: "search", matches, limited: stop() || limited };
}

/** Cursors live only for one authenticated connection. They convey no rights. */
export class FolderCalls {
  private readonly pages = new Map<string, Page>();
  readonly runLocalFolderCall = async (
    volume: FolderVolume,
    claim: FolderCallClaim,
    current: () => boolean,
  ): Promise<FolderCallResult> => {
    const { call, organizationId, ownerId, agentId, folderId, revision, deviceId } = claim;
    if (!current() || !("folderId" in call) || call.op === "write") throw new FolderFault("denied");
    if (call.op === "read") {
      const { text, sha256 } = await readFolderFile(volume, call.path, L.read);
      return { kind: "read", text, path: call.path, sha256 };
    }
    const parent = call.target.kind === "root" ? "" : call.target.path;
    if (call.op === "search") return search(volume, parent, call.query, current);
    const listing = await enumerateFolder(volume, parent);
    const binding = sha256(
      canonicalJson({
        organizationId,
        ownerId,
        agentId,
        folderId,
        revision,
        deviceId,
        root: volume.identity,
        parent,
        listing,
      }),
    );
    const prev = call.continuation ? this.pages.get(call.continuation) : null;
    if (call.continuation && (!prev || prev.binding !== binding || prev.expires <= Date.now()))
      throw new FolderFault("stale");
    const offset = prev?.offset ?? 0;
    const entries = listing.entries
      .slice(offset, offset + L.list)
      .map(({ path, directory }) => ({ path, directory }));
    if (offset + entries.length >= listing.entries.length) return { kind: "list", entries, limited: false };
    const continuation = randomUUID();
    if (this.pages.size >= 64) {
      const oldest = this.pages.keys().next().value;
      if (oldest) this.pages.delete(oldest);
    }
    this.pages.set(continuation, { binding, offset: offset + entries.length, expires: Date.now() + 60000 });
    return { kind: "list", entries, limited: true, continuation };
  };
}
