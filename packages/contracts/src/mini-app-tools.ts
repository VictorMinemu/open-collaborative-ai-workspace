import { z } from "zod";
import { Id } from "./common";
import { MiniAppChange, MiniAppPage, MiniAppRead, MiniAppReceipt, MiniAppScope } from "./mini-app-api";
import { miniAppLimits as limits, miniAppFits } from "./mini-app-limits";
import { MiniAppDraftRequest } from "./mini-app-review";

export const MINI_APP_TOOL_NAMES = ["ocw_app_draft", "ocw_app_query", "ocw_app_change"] as const;
export type MiniAppToolName = (typeof MINI_APP_TOOL_NAMES)[number];

// The cell adds the event. The server binds the author and derives the draft request ID.
// A reference can only point to the exact reviewed generation. It cannot carry draft bytes.
const draft = { eventId: Id, kind: z.literal("draft") };
export const AgentChannelMiniAppDraft = z.union([
  MiniAppDraftRequest.options[0].omit({ requestId: true }).extend(draft),
  MiniAppDraftRequest.options[1].omit({ requestId: true }).extend(draft),
  z.strictObject({ eventId: Id, kind: z.literal("reference"), scope: MiniAppScope }),
]);
export type AgentChannelMiniAppDraft = z.infer<typeof AgentChannelMiniAppDraft>;

const bounded = z.unknown().refine((value) => miniAppFits(value, limits.requestBytes));
const request = { eventId: Id, scope: MiniAppScope };
export const AgentChannelMiniAppQuery = bounded.pipe(z.strictObject({ ...request, call: MiniAppRead }));
export type AgentChannelMiniAppQuery = z.infer<typeof AgentChannelMiniAppQuery>;
export const AgentChannelMiniAppChange = bounded.pipe(
  z.strictObject({
    ...request,
    call: MiniAppChange,
    toolCallId: z.string().min(1).max(200).optional(),
  }),
);
export type AgentChannelMiniAppChange = z.infer<typeof AgentChannelMiniAppChange>;

export const MINI_APP_REFUSAL_CODES = [
  "app_unavailable",
  "app_limit",
  "app_invalid",
  "app_conflict",
  "approval_required",
  "approval_pending",
  "approval_denied",
] as const;
export const MiniAppToolRefusal = z.enum(MINI_APP_REFUSAL_CODES);
export type MiniAppToolRefusal = z.infer<typeof MiniAppToolRefusal>;
export const MINI_APP_SENTENCES: Readonly<Record<MiniAppToolRefusal, string>> = {
  app_unavailable: "This app is unavailable.",
  app_limit: "This mini app has reached a limit.",
  app_invalid: "This mini app contains unsupported content.",
  app_conflict: "The data changed. Review the latest version before trying again.",
  approval_required: "This change needs approval.",
  approval_pending: "This change is waiting for approval.",
  approval_denied: "This change was declined.",
};
const refused = z
  .strictObject({ ok: z.literal(false), code: MiniAppToolRefusal, sentence: z.string().max(256) })
  .refine((r) => r.sentence === MINI_APP_SENTENCES[r.code]);
export function miniAppToolRefused(code: MiniAppToolRefusal) {
  return { ok: false as const, code, sentence: MINI_APP_SENTENCES[code] };
}
const posted = { ok: z.literal(true), messageId: Id, appId: Id };
export const AgentChannelMiniAppDraftResponse = z.union([
  z.strictObject({ ...posted, kind: z.literal("draft"), versionId: Id }),
  z.strictObject({ ...posted, kind: z.literal("reference"), releaseId: Id }),
  refused,
]);
export type AgentChannelMiniAppDraftResponse = z.infer<typeof AgentChannelMiniAppDraftResponse>;
export const AgentChannelMiniAppQueryResponse = z.union([
  z.strictObject({
    ok: z.literal(true),
    page: MiniAppPage.refine((page) => miniAppFits(page, limits.resultBytes)),
  }),
  refused,
]);
export type AgentChannelMiniAppQueryResponse = z.infer<typeof AgentChannelMiniAppQueryResponse>;
export const AgentChannelMiniAppChangeResponse = z.union([
  z.strictObject({ ok: z.literal(true), receipt: MiniAppReceipt }),
  refused,
]);
export type AgentChannelMiniAppChangeResponse = z.infer<typeof AgentChannelMiniAppChangeResponse>;
