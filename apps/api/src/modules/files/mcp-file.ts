import { createHash } from "node:crypto";
import { canonicalJson, isSafeWorkspaceText, type OcwMcpFile, type OcwMcpFileRef } from "@ocw/contracts";
import { savedFiles, type Tx } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import type { Core } from "../../core";
import { selectedUploads } from "../artifact";
import { MESSAGE_ACTION_KINDS, readableConversation } from "../chat";
import type { McpSource } from "../ocw-mcp";

export function fileVersion(ref: OcwMcpFileRef, version: string) {
  return createHash("sha256")
    .update(canonicalJson([ref, version]))
    .digest("hex");
}
export async function mcpFileDescription(
  core: Core,
  organizationId: string,
  readers: readonly string[],
  ref: OcwMcpFileRef,
) {
  if (!core.fileRefs || !readers.length || (ref.root === "saved" && readers.length !== 1)) return null;
  let found: { file: OcwMcpFile; source: McpSource; type: string; rawVersion: string } | null = null;
  for (const userId of readers) {
    const info = await core.fileRefs.describe({ organizationId, userId }, ref);
    if (!info?.version || info.root !== ref.root) return null;
    const version = fileVersion(ref, info.version);
    const label = info.name.trim();
    const file: OcwMcpFile = {
      ref,
      version,
      bytes: info.size,
      ...(label && Buffer.byteLength(label) <= 512 && isSafeWorkspaceText(label) && !/[/\\]/u.test(label)
        ? { label }
        : {}),
    };
    const source: McpSource = {
      sourceKind: ref.root === "memory" ? "memory" : "file",
      sourceId:
        ref.root === "attachment" ? ref.attachmentId : ref.root === "saved" ? ref.savedFileId : ref.fileId,
      sourceType: ref.root === "memory" ? "note" : ref.root,
      sourceVersion: ref.root === "memory" ? info.version : version,
      parentId:
        info.locator?.root === "attachment"
          ? info.locator.conversationId
          : info.locator?.root === "memory"
            ? info.locator.scopeId
            : null,
      tainted: true,
    };
    if (ref.root === "attachment" && (info.locator?.root !== "attachment" || !info.locator.messageId))
      return null;
    if (
      found &&
      (canonicalJson(found.file) !== canonicalJson(file) ||
        canonicalJson(found.source) !== canonicalJson(source))
    )
      return null;
    found = { file, source, type: info.contentType, rawVersion: info.version };
  }
  return found;
}

export async function retainsMcpFile(tx: Tx, userId: string, r: McpSource, lock = false) {
  if (r.sourceKind !== "file") return false;
  if (r.sourceType === "saved" && r.parentId === null) {
    const query = tx
      .select({ version: savedFiles.version })
      .from(savedFiles)
      .where(and(eq(savedFiles.id, r.sourceId), eq(savedFiles.ownerUserId, userId)));
    const [file] = await (lock ? query.for("share") : query);
    return (
      !!file &&
      fileVersion({ root: "saved", savedFileId: r.sourceId }, String(file.version)) === r.sourceVersion
    );
  }
  if (
    r.sourceType !== "attachment" ||
    !r.parentId ||
    !(await readableConversation(tx, userId, r.parentId, MESSAGE_ACTION_KINDS))
  )
    return false;
  const [file] = await selectedUploads(tx, {
    conversations: [r.parentId],
    allowedIds: [r.sourceId],
    lock,
    limit: 1,
    offset: 0,
  });
  return (
    !!file?.hash &&
    fileVersion({ root: "attachment", attachmentId: r.sourceId }, file.hash) === r.sourceVersion
  );
}
