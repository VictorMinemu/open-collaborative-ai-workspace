import { type PreparedApproval, prepareApprovalForCall } from "./request";

export type { PreparedApproval } from "./request";

import type { Tx } from "@ocw/db";
import type { ApiModule, App, Core } from "../../core";
import { HttpError } from "../../lib/errors";
// Types only: the approval service (07.2-06) is injected; 07.5-07 registers the `tool.call` kind on it.
import type { ApprovalService } from "../approval";
import { createPermissionService } from "../organization";
import { registerAdaptiveRoutes } from "./adaptive-routes";
import { registerConsentRoutes } from "./consent-routes";
import type { FolderApprovalPort } from "./folder";
import { createToolCallKind } from "./kind";
import {
  type ApprovalSubject,
  approvalModesFor,
  approverLabel,
  type LoadCatalog,
  loadToolApprovalPolicies,
  resolveFor,
  type StoredPolicy,
} from "./policies";
import { type ApprovalForCallInput, type ApprovalOutcome, approvalForCall } from "./request";
import type { ResolvedApproval } from "./resolve";
import { registerToolApprovalRoutes } from "./routes";

export { TOOL_CALL_KIND } from "@ocw/contracts";
export { type AdaptiveClaim, finishAdaptiveCall, startAdaptiveCall } from "./adaptive-claims";
export { inventoryBinding } from "./adaptive-descriptor";
export { helperGrant, pendingHelperTool } from "./helper-grant";
/** 07.8-14: the card permalink of an approval (the activity's "Needs approval →"). */
export { approvalMessageRouteOf, ruleDeciders, TOOL_CALL_RESOURCE } from "./kind";
export { personalCounts, saveConnectorApproval } from "./personal";
export {
  type ApprovalSubject,
  approvableCatalog,
  approvalFactsFor,
  approvalModesFor,
  approverLabel,
  approverLabels,
  type CatalogSourceLike,
  connectorApprovalSettings,
  type LoadCatalog,
  loadToolApprovalPolicies,
  resolveFor,
  type StoredPolicy,
} from "./policies";
/** ADR-0167: one approval for one publication in the bot's browser. */
export {
  claimPublication,
  openPublication,
  type PublicationFile,
  releasePublication,
  samePublication,
  stepOf,
} from "./publication";
export {
  type ApprovalDenial,
  type ApprovalForCallDeps,
  type ApprovalForCallInput,
  type ApprovalOutcome,
  approvalForCall,
  sharedAccountGrant,
  sharedConnectorGrant,
  type ToolCallSource,
  usableGrantArgs,
} from "./request";
export { type ApprovalFacts, type PolicyRow, type ResolvedApproval, resolveToolApproval } from "./resolve";
export { replaceScheduledConsent, scheduledChoices, scheduledSelections } from "./scheduled";
/** 07.8-10: the turn activity masks every string with the same display masker as an approval card (R2). */
export { argumentsDisplay, cut, humanizeKey, maskForDisplay, orderPreview } from "./view";

export interface ToolApprovalDeps {
  folders?: FolderApprovalPort;
  approvals: ApprovalService;
  /** `bot-capabilities` `loadCatalog`, injected so this module never imports it (P-10). */
  loadCatalog: LoadCatalog;
  miniAppsAvailable?: boolean;
}

/** What later plans (07.5-07 gate, 07.5-11 turn assembly) and tests use. */
export interface ToolApprovalService {
  /** Every rule of the caller's organization with its scope path. */
  policies(tx: Tx): Promise<StoredPolicy[]>;
  /** Per offered tool, `always` or `when_tainted` (absent: no approval) for turn assembly (07.5-11). */
  approvalModesFor(
    tx: Tx,
    subject: ApprovalSubject,
    tools: readonly string[],
  ): Promise<Map<string, "always" | "when_tainted">>;
  /** The effective rule for one call (the gate's call-time re-decision, 07.5-07). */
  resolveFor(tx: Tx, subject: ApprovalSubject, tool: string): Promise<ResolvedApproval | null>;
  /** "Leads of Sales", "Admins", "Marta Gil or 2 others", "The person who asked". */
  approverLabel(tx: Tx, r: ResolvedApproval): Promise<string>;
  /**
   * The one decision of an agent action that may need a person (07.5-07): none, the grant consumed for this call, one
   * pending request with its card, or a refusal. Inside the caller's claim transaction, opened as the turn's human.
   */
  prepareApprovalForCall(tx: Tx, c: ApprovalForCallInput): Promise<PreparedApproval>;
  approvalForCall(tx: Tx, c: ApprovalForCallInput): Promise<ApprovalOutcome>;
}

/**
 * `tool-approval` module (Phase 07.5, D-01, D-04, APPROVE-01): per-tool approval policies of an organization and its
 * units, resolved strictest-wins for an (agent, human, tool). Routes (all `authz: user`):
 * GET `/tool-approval-policies/access`, GET/POST `/tool-approval-policies`, PATCH/DELETE `/tool-approval-policies/:id`,
 * GET `/tool-approval-policies/history`. Every change is audited (`tool_approval_policy.created|updated|deleted`).
 */
export function createToolApprovalModule(
  core: Core,
  deps: ToolApprovalDeps,
): { module: ApiModule; service: ToolApprovalService } {
  const perms = createPermissionService(core);
  // 07.5-07: the `tool.call` grant kind lives on the injected 07.2 primitive.
  deps.approvals.register(createToolCallKind({ core, perms, folders: deps.folders }));
  core.helperApprovalVisible = async (tx, id, viewerId) => {
    try {
      const request = await deps.approvals.get(tx, id, viewerId);
      return request.status === "pending" && new Date(request.expiresAt) > new Date();
    } catch (error) {
      if (error instanceof HttpError && error.statusCode === 404) return false;
      throw error;
    }
  };
  core.closeHelperApprovals = (tx, ids) => deps.approvals.closeGone(tx, { ids });
  const service: ToolApprovalService = {
    policies: (tx) => loadToolApprovalPolicies(tx),
    approvalModesFor,
    resolveFor,
    approverLabel,
    prepareApprovalForCall: (tx, c) =>
      prepareApprovalForCall(tx, { core, approvals: deps.approvals, folders: deps.folders }, c),
    approvalForCall: (tx, c) =>
      approvalForCall(tx, { core, approvals: deps.approvals, folders: deps.folders }, c),
  };
  return {
    service,
    module: {
      name: "tool-approval",
      register(app: App) {
        registerAdaptiveRoutes(app, core, perms);
        registerConsentRoutes(app, core);
        registerToolApprovalRoutes(app, core, perms, {
          loadCatalog: deps.loadCatalog,
          miniAppsAvailable: deps.miniAppsAvailable ?? false,
        });
      },
    },
  };
}

export { lockPolicySnapshot, lockReviewSources } from "./binding";
export { decideDelegationReview, delegationReviewState, freezeDelegationReview } from "./delegation-review";
export {
  approvedFolderAction,
  type FolderApprovalPort,
  matchesFolderApproval,
  pendingFolderApprovals,
  storedFolderAction,
} from "./folder";
export { reviewProgress, seatProgress } from "./obligations";
export { reviewerGroups } from "./policy-roster";
export { applicablePolicies } from "./resolve";
export { reviewableArguments } from "./risk";
