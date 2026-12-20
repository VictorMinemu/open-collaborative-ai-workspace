import type { Tx } from "@ocw/db";
import { retainsTask } from "../agent-channel";
import { retainsChatSources } from "../chat";
import { retainsMcpFile } from "../files";
import { retainsMcpNote } from "../memory";
import type { McpSource } from "./dispatch";

/** Re-evaluate the typed dependency set at release and whenever a retained transcript is accessed. */
export async function retainsMcpSources(tx: Tx, userId: string, sources: readonly McpSource[], lock = false) {
  const chat: McpSource[] = [];
  for (const r of sources) {
    if (r.sourceKind === "file") {
      if (!(await retainsMcpFile(tx, userId, r, lock))) return false;
    } else if (r.sourceKind === "memory") {
      if (!(await retainsMcpNote(tx, userId, r, lock))) return false;
    } else if (r.sourceKind === "task") {
      if (!(await retainsTask(tx, userId, r, lock))) return false;
    } else chat.push(r);
  }
  return retainsChatSources(tx, userId, chat, lock);
}
