import { createHash } from "node:crypto";
import {
  isUnderFolder,
  type MemoryIndexEntry,
  type MemoryIndexPage,
  type MemoryIndexQuery,
  type MemoryReferences,
  memoryPathKey,
} from "@ocw/contracts";
import { memoryFiles, memorySpillLinks, type Tx } from "@ocw/db";
import { and, desc, eq, isNull } from "drizzle-orm";
import { conflict } from "../../lib/errors";
import { loadRules, memoryResource, type PermissionService } from "../organization";
import {
  anyReadDeny,
  asActor,
  decideAgentRead,
  decideMemory,
  filterReadable,
  type MemoryActor,
  type MemoryAudience,
} from "./access";
import { personPathId, visiblePersonPaths } from "./person-path";
import { loadScope, memoryNotFound } from "./scopes";

interface FileName {
  id: string;
  path: string;
  outsideContent: boolean;
}
type Visible = FileName & { person?: { id: string; label: string } };
const byPath = (a: { path: string }, b: { path: string }) => {
  const x = memoryPathKey(a.path),
    y = memoryPathKey(b.path);
  return x < y ? -1 : x > y ? 1 : a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
};

/** Decide the scope once. Make a batched path pass for each reader, never a query per file.
 * Both the file id and the name stay server-side until all those decisions have succeeded. */
async function visibleNames(
  perms: PermissionService,
  tx: Tx,
  actor: MemoryActor,
  scopeId: string,
  folder: string,
  audience?: MemoryAudience,
): Promise<Visible[]> {
  const scope = await loadScope(tx, scopeId);
  if (actor.kind === "agent") {
    if (
      !audience ||
      !(await decideAgentRead(perms, tx, loadRules, scope.facts, { ...actor, audience })).allowed
    )
      throw memoryNotFound();
  } else if (
    actor.kind !== "user" ||
    !(await decideMemory(perms, tx, actor, "memory.read", scope.facts, undefined)).allowed
  )
    throw memoryNotFound();
  const rows = await tx
    .select({ id: memoryFiles.id, path: memoryFiles.path, outsideContent: memoryFiles.outsideContent })
    .from(memoryFiles)
    .where(and(eq(memoryFiles.scopeId, scopeId), isNull(memoryFiles.deletedAt)));
  const candidates = folder ? rows.filter((f) => isUnderFolder(f.path, folder)) : rows;
  let visible = await filterReadable(perms, tx, actor, scope.facts, candidates, (f) => f.path);
  if (audience?.unbounded) {
    const rules = await loadRules(tx);
    visible = visible.filter((f) => !anyReadDeny(rules, memoryResource(scope.facts, f.path, null)));
  } else if (audience) {
    for (const userId of new Set(audience.userIds)) {
      if (!visible.length) break;
      if (actor.kind === "agent" && userId === actor.onBehalfOfUserId) continue;
      visible = await perms.filterFor(tx, { kind: "user", userId }, visible, "memory.read", (f) =>
        memoryResource(scope.facts, f.path, { kind: "user", id: userId }),
      );
    }
  }
  const members = await visiblePersonPaths(
    perms,
    tx,
    actor,
    visible.map((f) => f.path),
    audience,
  );
  return visible.sort(byPath).flatMap((f): Visible[] => {
    const id = personPathId(f.path);
    if (!id) return [f];
    const label = members.get(id);
    return label ? [{ ...f, person: { id, label } }] : [];
  });
}

type Child = { entry: MemoryIndexEntry; outside: boolean };
function children(files: Visible[], folder: string) {
  const depth = folder ? folder.split("/").length - 1 : 0;
  const children = new Map<string, Child>();
  for (const f of files) {
    const parts = f.path.split("/").slice(depth);
    const first = parts[0];
    if (!first) continue;
    const entry: MemoryIndexEntry =
      parts.length > 1
        ? { kind: "folder", label: first, path: `${first}/INDEX.md` }
        : f.person
          ? { kind: "person", path: first, label: f.person.label, personId: f.person.id }
          : { kind: "file", path: first, label: first };
    const key = memoryPathKey(entry.path);
    const previous = children.get(key);
    if (previous) previous.outside ||= f.outsideContent;
    else children.set(key, { entry, outside: f.outsideContent });
  }
  return [...children.values()].sort((a, b) => byPath(a.entry, b.entry));
}
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

/** The cursor commits only to the ordered public projection for this reader. A changed page must restart. */
export async function projectMemoryIndex(
  perms: PermissionService,
  tx: Tx,
  actor: MemoryActor,
  scopeId: string,
  query: MemoryIndexQuery,
  audience?: MemoryAudience,
) {
  return asActor(tx, actor, async () => {
    const { folder, cursor } = query;
    const rows = children(await visibleNames(perms, tx, actor, scopeId, folder, audience), folder);
    if (!rows.length && (folder || actor.kind === "agent")) throw memoryNotFound();
    const signature = hash(JSON.stringify([folder, rows.map((r) => r.entry)]));
    const token = (offset: number) => hash(`${signature}/${offset}`);
    const start = cursor ? rows.findIndex((_, i) => i > 0 && token(i) === cursor) : 0;
    if (start < 0) throw conflict("The folder changed. Open it again.", "memory_index_changed");
    const index: MemoryIndexPage = { folder, entries: [], cursor: null };
    let outsideContent = false;
    for (const [i, row] of rows.entries()) {
      if (i < start) continue;
      if (index.entries.length === 50) break;
      const after = i + 1 === rows.length ? null : token(i + 1);
      const entries = [...index.entries, row.entry];
      if (Buffer.byteLength(JSON.stringify({ folder, entries, cursor: after })) > 8192) break;
      index.entries = entries;
      index.cursor = after;
      outsideContent ||= row.outside;
    }
    return { index, outsideContent };
  });
}

export async function rootReferences(
  perms: PermissionService,
  tx: Tx,
  actor: MemoryActor,
  scopeId: string,
  rootFileId: string,
  audience?: MemoryAudience,
): Promise<MemoryReferences> {
  return asActor(tx, actor, async () => {
    const visible = await visibleNames(perms, tx, actor, scopeId, "", audience);
    const files = visible.filter((f) => actor.kind !== "agent" || !f.outsideContent);
    if (!files.some((f) => f.id === rootFileId && memoryPathKey(f.path) === "memory.md")) return [];
    const links = await tx
      .select({ id: memorySpillLinks.topicFileId })
      .from(memorySpillLinks)
      .where(and(eq(memorySpillLinks.rootFileId, rootFileId), eq(memorySpillLinks.scopeId, scopeId)))
      .orderBy(desc(memorySpillLinks.rootVersion));
    const byId = new Map(files.map((f) => [f.id, f]));
    const refs: MemoryReferences = [];
    const add = (ref: MemoryReferences[number]) => {
      if (refs.length < 50 && !refs.some((r) => r.kind === ref.kind && r.path === ref.path)) refs.push(ref);
    };
    for (const link of links) {
      const topic = byId.get(link.id);
      if (topic) add({ kind: "continuation", path: topic.path, label: "Open topic" });
      if (refs.length === 1) break;
    }
    for (const f of children(files, "")) {
      const { entry } = f;
      if (entry.kind === "folder" && ["topics", "people"].includes(memoryPathKey(entry.label)))
        add({
          kind: "index",
          path: entry.path,
          label: memoryPathKey(entry.label) === "topics" ? "Topics" : "People",
        });
      if (entry.kind === "file" && memoryPathKey(entry.path) === "weekly-log.md")
        add({ kind: "file", path: entry.path, label: "Weekly log" });
    }
    for (const link of links) {
      const topic = byId.get(link.id);
      if (topic) add({ kind: "continuation", path: topic.path, label: "Open topic" });
    }
    for (const f of files)
      if (f.person) add({ kind: "person", path: f.path, label: f.person.label, personId: f.person.id });
    return refs;
  });
}
