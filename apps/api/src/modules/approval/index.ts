import type { ApiModule, App, Core } from "../../core";
import { recordAdaptiveFeedback } from "./adaptive-holds";
import { runAdaptiveSweep } from "./adaptive-sweep";
import { registerInsightRoutes } from "./insight-routes";
import { registerApprovalRoutes } from "./routes";
import { type ApprovalService, createApprovalService } from "./service";

export { reportAdaptiveFailure } from "./adaptive-holds";
export { adaptiveObservation, predictAdaptive } from "./adaptive-observations";
export { type AdaptiveSeries, adaptiveClock, adaptiveSeries, emptyEvidence } from "./adaptive-series";
export {
  accountNamed,
  approvalMeant,
  bindStartCheck,
  type ConsentProof,
  consentScope,
  consentUsed,
  corrects,
  destinationsAllowed,
  type Exchange,
  exchangeOf,
  filesGiven,
  outsideOf,
  personNamed,
  proveConsent,
  publicationRead,
  publishedWith,
  registerChatConsent,
  reportConsent,
  textShown,
  underConsent,
} from "./chat-consent";
export { type Said, wholeOnCard } from "./consent-targets";
export { actionHash, type HashAtom } from "./hash";
/**
 * The `approval` module (MEM-06, D-05, D-08, ADR-0023): the reusable approve-and-apply primitive. Kinds register on
 * the service (07.2 memory proposals, 07.5 tool-call grants, 07.6 automation confirmations); this module never imports
 * them, and chat reaches it only through the chat-agent bridge.
 */
export { isApprovalStatisticsAdmin } from "./insight-routes";
export { activeApprovalTask, approvalParent, approvalSourceTurn, bindSubagentApprovalTurn } from "./lineage";
export { predictApproval } from "./observations";
export { registerDecisionPreflight } from "./preflight";
export type {
  ApplyResult,
  ApprovalCardContent,
  ApprovalCardLink,
  ApprovalCardTurn,
  ApprovalKind,
  ApprovalRow,
} from "./registry";
export type {
  ApprovalService,
  ConsumeGrantResult,
  DecideInput,
  PendingApproval,
  ProvedConsent,
  RequestApprovalInput,
} from "./service";

export function createApprovalModule(core: Core): { module: ApiModule; service: ApprovalService } {
  const service = createApprovalService(core);
  // Chat shows and decides the cards that mirror a request through the bridge (it never imports this module).
  core.chatAgent.registerLinkedCards(service.linkedCards);
  core.chatAgent.onNegativeAgentReaction((tx, messageId, agentId) =>
    recordAdaptiveFeedback(core, tx, { messageId, agentId, kind: "feedback" }),
  );
  return {
    service,
    module: {
      name: "approval",
      register(app: App) {
        registerApprovalRoutes(app, { core, service });
        registerInsightRoutes(app, core);
        core.jobs.schedule("adaptive_review.sweep", "* * * * *");
        core.jobs.work("adaptive_review.sweep", () => runAdaptiveSweep(core).then(() => undefined));
      },
    },
  };
}

export { invalidateTurnReviews, invalidateUnclaimedReviews } from "./review-invalidation";
export {
  checkDigest,
  earlierStartAnswer,
  type JudgedAction,
  type JudgedSend,
  orderIsTheirs,
  type Pick,
  type PreparedStartCheck,
  pickOf,
  type StartChecked,
  startInputDigest,
  writtenBefore,
} from "./start-check";

export { recordReviewVote, reviewVotes } from "./votes";
