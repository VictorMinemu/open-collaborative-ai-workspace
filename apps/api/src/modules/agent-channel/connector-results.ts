import { BUILTIN_TOOLS, SandboxFilePath } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { Core } from "../../core";
import type { PermissionService } from "../organization";
import { loadSandboxBot, type SandboxdClient } from "../sandbox";
import { approvalModesFor } from "../tool-approval";
import type { CellPrincipal } from "./auth";
import type { AgentTurnRow } from "./claim";
import { runSandboxCall } from "./sandbox";
import type { ToolApprovalGate } from "./tool-calls";

/**
 * ADR-0183: the whole text of a connector answer that does not fit in the model's 32 KB, saved in the agent's own
 * sandbox so it works on all of it with code.
 *
 * Only for a personal agent answering its owner: that workspace is read by nobody else. One `runSandboxCall` of the
 * `ocw_sandbox_write` kind, so every switch, the turn's budget, the organization's cap and the audit apply as to any
 * write of the agent. The connector call has already tainted the turn, and reading the file back taints any later one.
 */

export const RESULTS_DIR = "connector-results";
/** The newest files kept: more than one turn can make, and never enough to fill the workspace. */
export const RESULTS_KEPT = 40;
/** The call has to answer inside the cell's 55 s, the service's own 30 s included. */
const SAVE_WITHIN_MS = 15_000;
const ANSWER_WITHIN_MS = 45_000;

export interface SaveDeps {
  perms: Pick<PermissionService, "decide">;
  toolApproval: ToolApprovalGate;
  sandbox: SandboxdClient | null;
}

/**
 * Whether a cut answer of this turn may be saved, decided with the call. A write a person approves is never made or
 * asked for on its own. `runSandboxCall` decides the switches, the budget and the cap again.
 */
export async function savesResults(tx: Tx, turn: AgentTurnRow): Promise<boolean> {
  if (turn.privateKind || turn.originKind === "person_request") return false;
  const write = BUILTIN_TOOLS.sandboxWrite;
  if (!turn.tools.includes(write) || !turn.tools.includes(BUILTIN_TOOLS.sandboxExec)) return false;
  const bot = await loadSandboxBot(tx, turn.agentId);
  if (bot?.facts.scope !== "personal" || bot.facts.ownerUserId !== turn.userId) return false;
  return (await approvalModesFor(tx, { agentId: turn.agentId, userId: turn.userId }, [write])).size === 0;
}

const slug = (name: string) =>
  name
    .normalize("NFKD")
    .replace(/[^\w]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .toLowerCase()
    .slice(0, 60);

function extensionOf(text: string): "json" | "txt" {
  try {
    JSON.parse(text);
    return "json";
  } catch {
    return "txt";
  }
}

/** The file's path in the workspace, or null when it was not saved: the answer then only says that it was cut. */
export async function saveResult(
  core: Core,
  deps: SaveDeps,
  cell: CellPrincipal,
  p: {
    eventId: string;
    agentId: string;
    callId: string;
    serverId: string;
    server: string;
    tool: string;
    text: string;
    /** When the connector call began. */
    startedAt: number;
  },
): Promise<string | null> {
  const left = Math.min(SAVE_WITHIN_MS, ANSWER_WITHIN_MS - (Date.now() - p.startedAt));
  if (!deps.sandbox || left <= 0) return null;
  const name = [slug(p.server), slug(p.tool), p.callId.slice(-12)].filter(Boolean).join("-");
  const path = `${RESULTS_DIR}/${name}.${extensionOf(p.text)}`;
  if (!SandboxFilePath.safeParse(path).success) return null;
  const size = Buffer.byteLength(p.text);
  // Ids and sizes only: never the names, the path or the text.
  const ids = { connectorCallId: p.callId, serverId: p.serverId };
  try {
    return await runSandboxCall(
      core,
      {
        perms: deps.perms,
        toolApproval: deps.toolApproval,
        client: deps.sandbox,
        budgets: { apiCall: left, ensure: left },
      },
      cell,
      {
        tool: BUILTIN_TOOLS.sandboxWrite,
        body: { eventId: p.eventId, agentId: p.agentId },
        args: { path, connectorCallId: p.callId },
        stepInput: { path },
        auditAction: "sandbox.connector_result_saved",
        auditIds: ids,
        failureAudit: (reason) => ({ reason, ...ids }),
        retryOnGone: true,
        call: async (client, target) => {
          await client.call("filesImport", {
            target,
            turnId: p.eventId,
            path,
            data: Buffer.from(p.text).toString("base64"),
            overwrite: true,
          });
          // The answer is saved: a failed clean-up is the next one's work.
          await prune(client, target, p.eventId).catch(() => {});
          return null;
        },
        finish: async () => ({ response: path, stepResult: { size }, audit: { ...ids, size } }),
      },
    );
  } catch {
    // Refused or failed: recorded and audited by `runSandboxCall`.
    return null;
  }
}

async function prune(
  client: SandboxdClient,
  target: { orgId: string; agentId: string },
  turnId: string,
): Promise<void> {
  const { entries } = await client.call("filesList", { target, path: RESULTS_DIR, hidden: true });
  const old = entries
    .filter((e) => e.kind === "file")
    .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt))
    .slice(RESULTS_KEPT);
  for (const e of old) await client.call("filesDelete", { target, turnId, path: e.path, recursive: false });
}
