import { AgentCard, AgentCardDecisionRequest } from "../../../packages/contracts/src/agent-cards";
import type { ApprovalScope } from "../../../packages/contracts/src/approval-consent";
import {
  ApprovalDecisionRequest,
  ApprovalDetail,
  ApprovalSummary,
} from "../../../packages/contracts/src/approvals";
import { InboxItem } from "../../../packages/contracts/src/approvals-inbox";
import {
  QuestionAnswerRequest,
  QuestionAnswerResponse,
  type QuestionView,
} from "../../../packages/contracts/src/questions";
import type { ToolCallApprovalView } from "../../../packages/contracts/src/tool-approvals";
import { type Access, MobileError, type Principal, reason, sameOwner } from "./identity";
import { itemKey, loadApprovals } from "./inbox";

type Call = ApprovalDetail & { view: ToolCallApprovalView };
export type Review =
  | { type: "connection_request"; path: string | null }
  | { type: "handoff"; path: string }
  | { type: "approval"; detail: Call; scopes: ApprovalScope[]; warnings: string[]; origin: string | null }
  | { type: "question"; question: QuestionView; agent: string; origin: string | null };
export type Choice =
  | { type: "approve"; scope: ApprovalScope }
  | { type: "deny" }
  | { type: "answer"; answer: QuestionAnswerRequest };

const messages = {
  approved: "Approved.",
  denied: "Rejected.",
  recorded: "Your decision was recorded.",
  answered: "Answer sent.",
  already: "This question was already answered.",
  closed: "This request is no longer pending.",
  changed: "This request changed. Review it again.",
  uncertain: "We couldn’t confirm the result. Refresh to check the current request.",
};
export type DecisionResult = keyof typeof messages;
export const decisionMessage = (result: DecisionResult) => messages[result];

type Snapshot = { item: InboxItem; review: Review; card: AgentCard | null };
type Receipt = { owner: Principal; item: InboxItem; shown: string; snapshot: string };
// A review is a single-use display receipt. Only the owning server routes authorize a decision.
const receipts = new WeakMap<Review, Receipt>();
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
function valid(
  condition: unknown,
  code: "missing" | "invalid" | "changed" | "denied" = "changed",
): asserts condition {
  if (!condition) throw new MobileError(code);
}
function openOnly(item: Extract<InboxItem, { type: "approval" }>): Snapshot {
  return { item, card: null, review: { type: "handoff", path: "/approvals/" + item.approval.id } };
}
async function liveCard(access: Access, id: string) {
  const parsed = AgentCard.safeParse(await access.request("GET", "/cards/" + id));
  valid(parsed.success, "invalid");
  valid(parsed.data.platformOwned, "denied");
  return parsed.data;
}
async function snapshot(access: Access, from: InboxItem): Promise<Snapshot> {
  const { approvals } = await loadApprovals(access);
  const item = approvals.find((row) => itemKey(row) === itemKey(from));
  valid(item, "missing");
  valid(same(from, item));
  const pointer = item.pointer;
  const origin = pointer?.where.name ?? null;
  if (item.type === "connection_request") {
    valid(Date.parse(item.request.expiresAt) > Date.now(), "missing");
    return { item, card: null, review: { type: "connection_request", path: pointer?.route ?? null } };
  }
  if (item.type === "question") {
    valid(pointer, "denied");
    const card = await liveCard(access, pointer.cardMessageId);
    valid(
      card.kind === "question" &&
        card.question &&
        card.status === "pending" &&
        !card.decision &&
        same(card.question, item.question),
    );
    valid(Date.parse(item.question.expiresAt) > Date.now(), "missing");
    return {
      item,
      card,
      review: { type: "question", question: item.question, agent: item.agent.name, origin },
    };
  }
  const summary = item.approval;
  valid(summary.viewerCan.includes("decide"), "denied");
  valid(Date.parse(summary.expiresAt) > Date.now(), "missing");
  if (item.decision !== "inline" || summary.kind !== "tool.call" || summary.mode !== "grant")
    return openOnly(item);
  const response = ApprovalDetail.safeParse(await access.request("GET", "/approvals/" + summary.id));
  valid(response.success, "invalid");
  const { view, ...fields } = response.data;
  valid(same(summary, fields));
  const quorum = summary.quorum;
  if (quorum) valid(quorum.canDecide && !quorum.ownDecision && quorum.state === "pending", "denied");
  // Complex effects and private reviews stay on their dedicated authenticated surface.
  if (
    view.type !== "tool_call" ||
    view.browser ||
    view.folder ||
    view.usedAt ||
    (view.account && "removed" in view.account)
  )
    return openOnly(item);
  if (view.quorum) valid(same(view.quorum, quorum));
  const card = pointer ? await liveCard(access, pointer.cardMessageId) : null;
  if (card) {
    const link = card.approval;
    valid(
      card.kind === "approval" &&
        card.status === "pending" &&
        !card.decision &&
        link &&
        link.id === summary.id &&
        link.actionHash === summary.actionHash &&
        link.status === "pending",
    );
    if (
      link.privateReview ||
      link.display !== "exact" ||
      link.kind !== summary.kind ||
      !card.viewerCan?.includes("decide")
    )
      return openOnly(item);
  }
  const scopes: ApprovalScope[] = ["once", ...(summary.reusableScopes ?? [])];
  return {
    item,
    card,
    review: {
      type: "approval",
      detail: { ...fields, view },
      scopes,
      warnings: card?.approval?.warnings ?? [],
      origin,
    },
  };
}

export async function reviewDecision(access: Access, selected: InboxItem): Promise<Review> {
  const parsed = InboxItem.safeParse(selected);
  valid(parsed.success, "invalid");
  const current = await snapshot(access, parsed.data);
  const shown = current.review;
  receipts.set(shown, {
    owner: { ...access.owner },
    item: parsed.data,
    shown: JSON.stringify(shown),
    snapshot: JSON.stringify(current),
  });
  return shown;
}
function consume(access: Access, shown: Review) {
  const receipt = receipts.get(shown);
  receipts.delete(shown);
  valid(receipt && sameOwner(access.owner, receipt.owner) && JSON.stringify(shown) === receipt.shown);
  return receipt;
}
async function confirm(access: Access, receipt: Receipt) {
  const fresh = await snapshot(access, receipt.item);
  valid(JSON.stringify(fresh) === receipt.snapshot && sameOwner(access.owner, receipt.owner));
  return fresh;
}
export async function handoffReview(access: Access, shown: Review) {
  const fresh = await confirm(access, consume(access, shown));
  valid(
    fresh.review.type === "handoff" ||
      (fresh.review.type === "connection_request" && fresh.review.path !== null),
  );
  return fresh.review.path;
}

function prepare(shown: Review, choice: Choice) {
  if (shown.type === "question") {
    valid(choice.type === "answer", "invalid");
    const parsed = QuestionAnswerRequest.safeParse(choice.answer);
    valid(parsed.success, "invalid");
    const input = parsed.data;
    valid(
      "option" in input ? input.option < shown.question.options.length : shown.question.allowOther,
      "invalid",
    );
    return { kind: "question", input } as const;
  }
  valid(shown.type === "approval" && (choice.type === "approve" || choice.type === "deny"), "invalid");
  if (choice.type === "approve") valid(shown.scopes.includes(choice.scope), "invalid");
  const body = ApprovalDecisionRequest.safeParse({
    actionHash: shown.detail.actionHash,
    ...(choice.type === "approve" ? { outcome: "approved", scope: choice.scope } : { outcome: "denied" }),
  });
  valid(body.success, "invalid");
  return { kind: "approval", input: body.data } as const;
}

async function post(
  access: Access,
  current: Snapshot,
  operation: ReturnType<typeof prepare>,
): Promise<DecisionResult> {
  const { item, card } = current;
  const message = item.pointer?.cardMessageId;
  if (operation.kind === "question") {
    valid(item.type === "question" && message);
    const result = QuestionAnswerResponse.safeParse(
      await access.request("POST", "/cards/" + message + "/answer", operation.input),
    );
    valid(result.success, "invalid");
    const q = result.data.question;
    const selected = "option" in operation.input ? operation.input.option : null;
    valid(
      q.id === item.question.id &&
        q.agentId === item.agent.id &&
        q.askedUserId === access.owner.userId &&
        q.answeredBy === access.owner.userId &&
        q.state === "answered" &&
        q.answer?.messageId === result.data.messageId &&
        q.answer.option === selected &&
        q.answer.label === (selected === null ? null : item.question.options[selected]),
      "invalid",
    );
    return "answered";
  }
  valid(item.type === "approval");
  const { input } = operation;
  const id = item.approval.id;
  const response =
    card && message
      ? AgentCard.safeParse(
          await access.request(
            "POST",
            "/cards/" + message + "/decision",
            AgentCardDecisionRequest.parse(input),
          ),
        )
      : ApprovalSummary.safeParse(await access.request("POST", "/approvals/" + id + "/decision", input));
  valid(response.success, "invalid");
  const data = response.data;
  const receipt = "actionHash" in data ? data : data.platformOwned ? data.approval : null;
  valid(receipt && receipt.id === id && receipt.actionHash === input.actionHash, "invalid");
  if (receipt.status === input.outcome) return input.outcome;
  if (receipt.status === "applied" && input.outcome === "approved") return "approved";
  if ("quorum" in receipt && receipt.quorum?.ownDecision === input.outcome) return "recorded";
  return "uncertain";
}

// Losing a list row alone cannot distinguish an answer from revocation.
// Read the platform card again, and never expose its answer or its author.
async function closedQuestion(access: Access, item: InboxItem): Promise<DecisionResult> {
  if (item.type !== "question" || !item.pointer) return "closed";
  try {
    const { kind, question } = await liveCard(access, item.pointer.cardMessageId);
    if (
      kind === "question" &&
      question?.id === item.question.id &&
      question.agentId === item.question.agentId &&
      question.askedUserId === access.owner.userId &&
      question.state === "answered"
    )
      return "already";
  } catch (error) {
    if (!["missing", "denied"].includes(reason(error))) throw error;
  }
  return "closed";
}

// A lost response may be a committed decision. A new read may establish that it
// was closed, but cannot attribute the outcome to this tap. Never repeat a POST.
async function reconcile(access: Access, item: InboxItem): Promise<DecisionResult> {
  const { approvals } = await loadApprovals(access);
  const row = approvals.find((r) => itemKey(r) === itemKey(item));
  if (!row) return closedQuestion(access, item);
  return same(item, row) ? "uncertain" : "changed";
}
export async function submitDecision(access: Access, shown: Review, choice: Choice): Promise<DecisionResult> {
  const receipt = consume(access, shown);
  const operation = prepare(shown, choice);
  let current: Snapshot;
  try {
    current = await confirm(access, receipt);
  } catch (error) {
    if (receipt.item.type === "question" && reason(error) === "missing") {
      return closedQuestion(access, receipt.item);
    }
    throw error;
  }
  try {
    const result = await post(access, current, operation);
    if (result !== "uncertain") return result;
  } catch (error) {
    if (!["offline", "changed", "missing", "invalid"].includes(reason(error))) throw error;
  }
  return reconcile(access, current.item);
}
