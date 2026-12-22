import type { PermissionMode, ToolApprovalMode } from "@ocw/contracts";

/**
 * Phase 07.42-13 (ADR-0117 §4, R-04): what the prompt's permission mode and the tool's strictest ADR-0026 rule say of
 * one call, the stricter of the two. Pure: who decides an `ask`, and whether anyone can, is `approval-hold.ts`.
 *
 * `readOnly` is the API's own classification (`isReadOnly` in `grant.ts`), never the hint a service gives of itself.
 */
export type FloorDecision = "run" | "ask" | "plan_mode";

/** Whether a rule of this mode asks now. */
export const ruleAsks = (rule: ToolApprovalMode | null | undefined, tainted: boolean) =>
  rule === "always" || (rule === "when_tainted" && tainted);

export function decideFloor(call: {
  mode: PermissionMode;
  readOnly: boolean;
  rule: ToolApprovalMode | null;
  tainted: boolean;
}): FloorDecision {
  if (!call.readOnly && call.mode === "plan") return "plan_mode";
  if (!call.readOnly && call.mode === "default") return "ask";
  return ruleAsks(call.rule, call.tainted) ? "ask" : "run";
}
