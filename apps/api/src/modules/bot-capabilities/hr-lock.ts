import { type BotCapabilities, BUILTIN_TOOLS, HR_TOOL_NAMES } from "@ocw/contracts";
import { hrSettings, type Tx } from "@ocw/db";

/**
 * 07.19 code review WR-10 (ADR-0054, D-29, PD-24): the organization's HR agent is locked away from every channel out of
 * the platform. Its turns read people's pay (`ocw_hr_person`, `ocw_hr_me`, ...), so a turn that also carried a web
 * fetch, an HTTP request with a key, a connector or MCP tool, a sandbox, a browser, a Work Zone session, a consult of
 * another bot or a memory write could send that pay out, or keep it where others read it, after reading injected
 * content. The persona starts with all of that off; this lock keeps it off:
 * - at configuration: `PATCH /agents/:id/capabilities` refuses to switch any of `HR_LOCKED_SWITCHES` on, or to grant
 *   any tool, on the organization's HR agent (400 `hr_agent_locked`);
 * - at every turn offer (`turnPolicy`): whatever its stored switches, grants, keys, profile or consult rules say, its
 *   turn keeps only `HR_AGENT_TOOLS` and lists the rest as withheld `hr_agent`. The stored turn is what every tool
 *   gate checks first (`turn.tools`), so nothing else can be called on it.
 *
 * Why not taint instead: the taint model marks a turn that READ untrusted outside content and then refuses its
 * side-effecting calls. An HR answer is the platform's own text built from the HR tables (trusted, never an injection
 * vector), and taint never stops a read tool such as `web_fetch`, which is exactly the exfiltration path here. So HR
 * answers stay `untrustedOutput: false`; removing the outside channels is what closes the path.
 *
 * Read in the caller's tenant transaction: `hr_settings` has no row policy beyond the tenant's (every member reads it).
 */

/** The tools an HR agent's turn may carry: its own, a card in its own conversation, and the turn's own files. */
export const HR_AGENT_TOOLS: ReadonlySet<string> = new Set<string>([
  ...HR_TOOL_NAMES,
  BUILTIN_TOOLS.agentCard,
  BUILTIN_TOOLS.attachmentRead,
]);

/** The capability switches that stay off on the HR agent. */
export const HR_LOCKED_SWITCHES = [
  "internet",
  "memory",
  "sandbox",
  "browser",
  "longTasks",
] as const satisfies readonly (keyof BotCapabilities)[];

/** Whether `agentId` is the organization's HR agent (`hr_settings.agent_id`). */
export async function isOrganizationHrAgent(tx: Tx, agentId: string): Promise<boolean> {
  return (await organizationHrAgentMatcher(tx))(agentId);
}

/** Load the same exclusion once when enumerating several candidates in this transaction. */
export async function organizationHrAgentMatcher(tx: Tx) {
  const [row] = await tx.select({ agentId: hrSettings.agentId }).from(hrSettings).limit(1);
  const id = row?.agentId?.toLowerCase();
  return (agentId: string) => id === agentId.toLowerCase();
}
