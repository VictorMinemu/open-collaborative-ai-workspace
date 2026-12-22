import type { InboxItem } from "../../../packages/contracts/src/approvals-inbox";
import {
  advancedInboxMeta,
  CONNECT_COPY,
  connectLanguage,
} from "../../../packages/contracts/src/connect-copy";
import type { QuorumProgress } from "../../../packages/contracts/src/quorum";

const language = () => connectLanguage(Intl.DateTimeFormat().resolvedOptions().locale);
export const advancedWords = () => CONNECT_COPY[language()];

// Plain system text, including malicious control characters in names and labels.
export function displayText(value: string) {
  return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (c) => {
    if (c === "\n") return c;
    return "⟨U+" + c.codePointAt(0)?.toString(16).toUpperCase().padStart(4, "0") + "⟩";
  });
}
const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const two = (n: number) => String(n).padStart(2, "0");
export function instant(iso: string) {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "Time unavailable";
  return `${date.getUTCDate()} ${months[date.getUTCMonth()]} ${date.getUTCFullYear()}, ${two(date.getUTCHours())}:${two(date.getUTCMinutes())} UTC`;
}
export function approvalLine(row: InboxItem) {
  if (row.type === "connection_request") {
    const words = advancedWords();
    return {
      title: words.summary_turn_on,
      kind: words.advanced_title,
      actor: advancedInboxMeta(language(), row.request),
      agent: null,
      expires: instant(row.request.expiresAt),
      origin: null,
    };
  }
  const origin = row.pointer?.where.name ?? null;
  if (row.type === "question")
    return {
      title: row.question.question,
      actor: row.agent.name,
      agent: null,
      kind: "Question",
      expires: instant(row.question.expiresAt),
      origin,
    };
  const { kind, requestedBy, headline, expiresAt } = row.approval;
  return {
    title: headline?.title ?? "Review request",
    kind,
    actor: headline?.requester ?? requestedBy.displayName,
    agent: headline?.agent?.displayName ?? null,
    expires: instant(expiresAt),
    origin,
  };
}
export function readerLabel(count: number, area: "detail" | "conversation") {
  return `${count} ${count === 1 ? "person" : "people"} can read ${area === "detail" ? "this review" : "the conversation"}.`;
}
export function quorumLines(progress?: QuorumProgress) {
  if (!progress) return [];
  const result = [`${progress.completed} of ${progress.required} approvals received`];
  if (progress.amount) {
    const minor = String(progress.amount.amountMinor).padStart(3, "0");
    result.push(`${progress.amount.currency} ${minor.slice(0, -2)}.${minor.slice(-2)}`);
  }
  progress.groups.forEach((group, index) => {
    result.push(`Group ${index + 1} · ${group.completed} of ${group.required}`);
  });
  const requester = progress.requesterConfirmation;
  if (requester)
    result.push(
      requester.confirmed
        ? "Your personal confirmation was recorded."
        : requester.canConfirm
          ? "Confirm use of your signed-in session. This is separate from reviewer votes."
          : "Personal confirmation is still required.",
    );
  result.push("One rejection ends the request.");
  return result;
}
