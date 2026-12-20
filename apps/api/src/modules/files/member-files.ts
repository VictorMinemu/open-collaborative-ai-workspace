import type { OcwMcpArgs, OcwMcpFileRef, OcwMcpTarget } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { Core } from "../../core";
import { selectedUploads } from "../artifact";
import { createConversationAccess, MESSAGE_ACTION_KINDS } from "../chat";
import { type MemoryService, workspaceNoteScope } from "../memory";
import type { McpPrincipal } from "../ocw-mcp";
import { mcpFileDescription } from "./mcp-file";
import { selectedSaved } from "./saved";

type Op = OcwMcpArgs<"files">;
type Choice = { ref: OcwMcpFileRef; hash: string | null };
function provision(p: McpPrincipal, kind: OcwMcpTarget["kind"]) {
  return p.resources?.filter((r) => r.kind === kind).map((r) => r.id) ?? null;
}
async function candidates(
  tx: Tx,
  core: Core,
  memory: MemoryService,
  p: McpPrincipal,
  op: Op,
  offset: number,
  limit: number,
): Promise<Choice[] | null> {
  const ref = op.op === "list" ? null : op.ref;
  const root = op.op === "list" ? op.source : op.ref.root;
  if (root === "saved") {
    if (p.readers.length !== 1) return null;
    const allowedIds = provision(p, "saved");
    const id = ref?.root === "saved" ? ref.savedFileId : null;
    if (id && allowedIds && !allowedIds.includes(id)) return null;
    const rows = await selectedSaved(tx, p.userId, id ? [id] : allowedIds, limit, offset);
    return rows.map((row) => ({ ref: { root: "saved", savedFileId: row.id }, hash: row.hash }));
  }
  if (root === "memory") {
    const id = ref?.root === "memory" ? ref.fileId : null;
    const scopeId = id
      ? await workspaceNoteScope(tx, id)
      : op.op === "list" && op.source === "memory"
        ? op.scopeId
        : null;
    const allowed = provision(p, "scope");
    if (!scopeId || (allowed && !allowed.includes(scopeId))) return null;
    const view = await memory.memoryForMember(tx, p.readers, scopeId, id ?? undefined);
    if (!view) return null;
    return view.ids
      .toSorted()
      .slice(offset, offset + limit)
      .map((fileId) => ({ ref: { root: "memory", fileId }, hash: null }));
  }
  const allowedIds = provision(p, "attachment");
  const id = ref?.root === "attachment" ? ref.attachmentId : null;
  if (id && allowedIds && !allowedIds.includes(id)) return null;
  const conversationId = op.op === "list" && op.source === "attachment" ? op.conversationId : null;
  const allowedConversations = provision(p, "conversation");
  if (conversationId && allowedConversations && !allowedConversations.includes(conversationId)) return null;
  const access = createConversationAccess(core);
  let conversations: string[] | null = conversationId ? [conversationId] : allowedConversations;
  for (const viewer of p.readers) {
    const visible = new Set(
      await access.readableIds(tx, viewer, { kinds: MESSAGE_ACTION_KINDS, includeArchived: true }),
    );
    conversations = conversations ? conversations.filter((c) => visible.has(c)) : [...visible];
  }
  if (!conversations?.length) return null;
  const rows = await selectedUploads(tx, {
    conversations,
    allowedIds: id ? [id] : allowedIds,
    offset,
    limit,
  });
  return rows.map((row) => ({ ref: { root: "attachment", attachmentId: row.id }, hash: row.hash }));
}

/** Descriptions come from the same owning resolver used by Files. Narrow before paging. */
export async function filesForMember(
  tx: Tx,
  core: Core,
  memory: MemoryService,
  p: McpPrincipal,
  op: Op,
  offset: number,
  limit: number,
) {
  const rows = await candidates(tx, core, memory, p, op, offset, op.op === "list" ? limit + 1 : 1);
  if (!rows) return null;
  const items = [];
  for (const row of rows.slice(0, limit)) {
    const found = await mcpFileDescription(core, p.organizationId, p.readers, row.ref);
    if (!found) return null;
    items.push({ ...found, hash: row.hash });
  }
  return { items, more: rows.length > limit };
}
