import { randomUUID } from "node:crypto";
import { isUnderFolder, MemorySpill, memorySplitPreview, permissionMatches } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { conflict } from "../../lib/errors";
import { loadRules } from "../organization";

export type RootSpill = { head: string; spill: MemorySpill };

/** Split only an overflowing top-level root. Never edit the original Markdown to make a link. */
export function planRootSpill(path: string, content: string, topicPath?: string): RootSpill | null {
  const preview = memorySplitPreview(path, content);
  if (!preview) return null;
  const { head, rest } = preview;
  const spill = MemorySpill.parse({
    path: topicPath ?? `topics/main-${randomUUID()}.md`,
    content: rest,
  });
  if (!Buffer.concat([Buffer.from(head), Buffer.from(spill.content)]).equals(Buffer.from(content)))
    throw new Error("Cannot preserve memory bytes");
  return { head, spill };
}

/**
 * Same scope, same role, membership, agent and device constraints. Only a folder rule
 * can distinguish these resources. A source-only deny or destination-only allow
 * prevents proving containment, even for a future or unbounded audience.
 */
export async function requireContainedRead(tx: Tx, from: string, to: string): Promise<void> {
  if (from === to) return;
  for (const rule of await loadRules(tx)) {
    if (!rule.pathPrefix || !permissionMatches(rule.permission, "memory.read")) continue;
    const origin = isUnderFolder(from, rule.pathPrefix);
    const target = isUnderFolder(to, rule.pathPrefix);
    if ((rule.effect === "deny" && origin && !target) || (rule.effect === "allow" && target && !origin)) {
      throw conflict("The destination may have a wider audience", "memory_version_conflict");
    }
  }
}
