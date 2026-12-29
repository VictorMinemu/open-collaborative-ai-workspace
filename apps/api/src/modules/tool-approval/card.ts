import {
  AGENT_CARD_FIELDS_MAX,
  type AgentCardField,
  type AgentCardInput,
  BUILTIN_TOOLS,
  isPrivateBotChat,
} from "@ocw/contracts";
import { conversations, type Tx } from "@ocw/db";
import { eq } from "drizzle-orm";
import type { ApprovalCardContent, ApprovalRow } from "../approval";
import { governed } from "./binding";
import {
  agentName,
  humanMembersOf,
  memberName,
  parseArgs,
  previewArgsOf,
  type SourceInfo,
  shownTarget,
  sourceOf,
  type ToolCallRow,
  titleOf,
} from "./kind";
import {
  browserActionView,
  browserSummaryTitle,
  isBrowserActionTool,
  isSandboxExecAfterSignIn,
  maskForDisplay,
  orderPreview,
  type PreviewResult,
  sandboxExecPreview,
  shortToolName,
  summaryTitle,
} from "./view";

/** 07.8-14 (R8): a browser action's fields as the card's preview (the values a person checks before approving). */
function browserPreview(args: Record<string, unknown>): PreviewResult {
  const v = browserActionView(args);
  const raw = typeof args.value === "string" ? args.value : "";
  return {
    fields: v.fields.map((f) => ({ key: f.label.toLowerCase(), label: f.label, value: f.value })),
    // ADR-0167: a publication's text takes as many fields as it needs, so its card shows all of it.
    truncated: v.browser.action === "publish" ? v.cutOff : raw.length > 500,
    notices: {
      hiddenCharacters: v.browser.action === "publish" && v.fields.some((f) => f.value.includes("⟨U+")),
      maskedSecret: raw !== "" && maskForDisplay(raw).masked,
    },
  };
}

/**
 * The platform-owned card that mirrors a `tool.call` request in its conversation (07.5-07, P-07, Pitfall 7, UI-SPEC
 * Surface 1). Card fields, the message body and every `message.updated` reach EVERY reader of the conversation, so the
 * card shows the call's values only where the requester alone reads it: a DM whose single human is the requester. Any
 * other conversation (channel, thread, group DM, AI chat) gets a summary: who wants to run which tool for whom, from
 * which source, and nothing of the arguments; the deciders and the requester review the values at `/approvals/<id>`.
 */

export const CARD_LABELS = { approve: "Approve", deny: "Deny", open: "Review" } as const;

export const TAINT_WARNING = (bot: string) =>
  `${bot} read outside content earlier in this turn. Check the values.`;
export const TRUNCATED_WARNING =
  "Some values are too long for the card. Review them in full before approving.";
export const HIDDEN_WARNING = "Contains hidden characters, shown as ⟨U+…⟩.";
export const MASKED_WARNING = "A value looks like a secret and is masked.";

export type CardDisplay = "exact" | "summary" | "review_only";

/**
 * The audience rule (pure): `exact` only for a private bot chat (`isPrivateBotChat`: a `dm` or an `agent_chat`) whose
 * single human member is the requester;
 * there, `review_only` when the card could not show every value as it is (a value cut at 500 characters, more fields
 * than a card holds, or a value that is empty or starts or ends with whitespace, which a card field trims).
 */
export function cardDisplay(p: {
  conversationKind: string | null;
  humanIds: readonly string[];
  requesterId: string;
  preview: PreviewResult;
  actionFields: number;
}): CardDisplay {
  // A person's private chat with the bot (their DM or one of their agent chats, 07.23 D-02/D-16), and only while the
  // requester really is its single human.
  const alone =
    p.conversationKind !== null &&
    isPrivateBotChat(p.conversationKind) &&
    p.humanIds.length === 1 &&
    p.humanIds[0] === p.requesterId;
  if (!alone) return "summary";
  const fits = p.actionFields + p.preview.fields.length <= AGENT_CARD_FIELDS_MAX;
  const asIs = p.preview.fields.every((f) => f.value.length > 0 && f.value === f.value.trim());
  return p.preview.truncated || !fits || !asIs ? "review_only" : "exact";
}

/** The card's display and how many of its leading fields are the ACTION section, for the stored call now. */
export async function cardDisplayOf(
  tx: Tx,
  t: ToolCallRow,
): Promise<{ display: CardDisplay; actionFields: number; preview: PreviewResult }> {
  if (t.tool === "ocw_local_folder")
    return { display: "summary", actionFields: 2, preview: orderPreview({}) };
  const [conv] = await tx
    .select({ kind: conversations.kind })
    .from(conversations)
    .where(eq(conversations.id, t.conversationId))
    .limit(1);
  const humanIds = conv && isPrivateBotChat(conv.kind) ? await humanMembersOf(tx, t.conversationId) : [];
  const browser = isBrowserActionTool(t.tool);
  const args = parseArgs(t);
  // 07.8-25 (D-13): a command with internet access after a sign-in shows its Command and Internet access.
  const preview = browser
    ? browserPreview(args)
    : isSandboxExecAfterSignIn(t.tool, args)
      ? sandboxExecPreview(args)
      : orderPreview(await previewArgsOf(tx, t, args));
  // A browser action's card is its R8 fields alone (Action, Element, Page, Session, Value or Option).
  const exactActionFields = browser ? 0 : shownTarget(t) ? 3 : 2;
  // App collection values stay off conversation cards even in a private DM.
  const display =
    t.tool === BUILTIN_TOOLS.appChange
      ? "summary"
      : cardDisplay({
          conversationKind: conv?.kind ?? null,
          humanIds,
          requesterId: t.requestedForUserId,
          preview,
          actionFields: exactActionFields,
        });
  return { display, actionFields: display === "summary" ? 2 : exactActionFields, preview };
}

function sourceLabel(s: SourceInfo, exact: boolean): string {
  switch (s.kind) {
    case "mcp":
      return exact ? `${s.name} · MCP server` : s.name;
    case "connector":
      if (!exact) return s.name;
      return s.account === "bot" ? `${s.name} · this bot's fixed account` : `${s.name} · your account`;
    case "plugin":
      return exact ? `${s.name} · plugin` : s.name;
    case "http":
      return exact && s.keyName ? `Keychain key ${s.keyName}` : "Web request";
    case "local_folder":
    case "sandbox":
    case "mini_app":
    case "browser":
      return s.name;
  }
}

const field = (label: string, value: string): AgentCardField => ({
  label,
  value: value.trim() ? value.slice(0, 500) : "(empty)",
});

export async function composeToolCallCard(
  tx: Tx,
  row: ApprovalRow,
  t: ToolCallRow,
  waitingFor: string,
): Promise<ApprovalCardContent> {
  if (governed(t)) {
    return {
      card: {
        kind: "approval",
        title: "Review requested",
        fields: [],
        status: "pending",
        actions: [{ kind: "open", label: "Review", target: `/approvals/${row.id}` }],
        summary: "An action needs review. Open the request to see what you can decide.",
      },
      inlineDecision: false,
      labels: CARD_LABELS,
    };
  }
  const source = await sourceOf(tx, t);
  const bot = await agentName(tx, t.agentId);
  const { display, actionFields, preview } = await cardDisplayOf(tx, t);
  const open = { kind: "open" as const, label: CARD_LABELS.open, target: `/approvals/${row.id}` };
  // Only three fit, and what the site itself says comes first (ADR-0167).
  const site = isBrowserActionTool(t.tool)
    ? browserActionView(parseArgs(t)).browser.publication?.warning
    : undefined;
  const warnings: string[] = [...(site ? [site] : []), ...(t.tainted ? [TAINT_WARNING(bot)] : [])];

  if (display === "summary") {
    const requesterName = (await memberName(tx, t.requestedForUserId)) ?? "Former member";
    const title = isBrowserActionTool(t.tool)
      ? browserSummaryTitle({ botName: bot, requesterName, args: parseArgs(t) })
      : summaryTitle({ botName: bot, tool: t.tool, requesterName });
    const card: AgentCardInput = {
      kind: "approval",
      title,
      fields: [field("Tool", shortToolName(t.tool)), field("Source", sourceLabel(source, false))],
      status: "pending",
      actions: [open],
      summary: `${title}. ${waitingFor}.`,
    };
    // No in-card decision: deciding happens on the review, which only the deciders and the requester can open.
    return { card, warnings, inlineDecision: false, labels: CARD_LABELS };
  }

  const title = await titleOf(tx, t, source);
  const target = shownTarget(t);
  const fields: AgentCardField[] = isBrowserActionTool(t.tool)
    ? preview.fields.slice(0, AGENT_CARD_FIELDS_MAX).map((p) => field(p.label, p.value))
    : [
        field("Tool", shortToolName(t.tool)),
        field("Source", sourceLabel(source, true)),
        // Never the internal server name (WINDOWS #221): only a real destination, such as an HTTP host.
        ...(target ? [field("Target", target)] : []),
        ...preview.fields.slice(0, AGENT_CARD_FIELDS_MAX - actionFields).map((p) => field(p.label, p.value)),
      ];
  if (display === "review_only") warnings.push(TRUNCATED_WARNING);
  if (preview.notices.hiddenCharacters) warnings.push(HIDDEN_WARNING);
  if (preview.notices.maskedSecret) warnings.push(MASKED_WARNING);
  const card: AgentCardInput = {
    kind: "approval",
    title,
    fields,
    status: "pending",
    actions: [open],
    // The message body (search, notifications) never carries a value, even in the requester's own DM.
    summary: title,
  };
  return { card, warnings: warnings.slice(0, 3), inlineDecision: true, labels: CARD_LABELS };
}
