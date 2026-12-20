import { z } from "zod";
import { AgentUsername, CreateAgentRequest, ModelId, ModelProviderKind } from "./agent";
import { Id, IsoDateTime } from "./common";
import type { CreatePermissionRuleRequest } from "./organization";
import { ReviewDigest, ReviewIdentity, ReviewLabel, ReviewRevision } from "./review-receipt";
import { detectSensitive, hasBlockingFinding } from "./sensitive-data";

export const DELEGATION_INSTRUCTIONS =
  "Answer questions for this team using only the current conversation. Ask a person before acting outside the conversation.";
export const DELEGATION_LIMITS = { days: 30, proposalsPerHour: 5, pending: 10, approvalMinutes: 15 } as const;
export const DELEGATE_KIND = "agent.delegate_change" as const;
const name = CreateAgentRequest.shape.name.pipe(ReviewLabel);
const description = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .refine(
    (s) => !/[\p{C}\p{Zp}\p{Zl}<>]/u.test(s) && !hasBlockingFinding(detectSensitive(s).findings),
    "Use a short plain description",
  )
  .nullable();
const values = z.strictObject({ name, description });
const createScope = z.strictObject({ operation: z.literal("create"), unitId: Id.nullable() });
const configureScope = z.strictObject({ operation: z.literal("configure"), targetId: Id });
export const DelegationSelection = z.discriminatedUnion("operation", [createScope, configureScope]);
export type DelegationSelection = z.infer<typeof DelegationSelection>;
export const DelegationFields = z
  .array(z.enum(["name", "description"]))
  .min(1)
  .max(2)
  .refine((fields) => new Set(fields).size === fields.length, "Select each field once");
export const RequestDelegation = z
  .strictObject({
    agentId: Id,
    selection: DelegationSelection,
    fields: DelegationFields,
    expiresAt: IsoDateTime,
  })
  .refine(
    (x) => x.selection.operation !== "create" || x.fields.includes("name"),
    "A new bot must have a name",
  );
export type RequestDelegation = z.infer<typeof RequestDelegation>;
export const DelegationProposal = z.discriminatedUnion("operation", [
  createScope.extend({ name, description: description.optional() }),
  configureScope.extend({
    changes: values
      .partial()
      .refine((c) => c.name !== undefined || c.description !== undefined, "Select a field to change"),
  }),
]);
export type DelegationProposal = z.infer<typeof DelegationProposal>;
export const AgentChannelDelegate = z.strictObject({
  eventId: Id,
  agentId: Id,
  proposal: DelegationProposal,
});
export type AgentChannelDelegate = z.infer<typeof AgentChannelDelegate>;
export const DelegateResult = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("proposed"), approvalId: Id }),
  z.strictObject({
    status: z.literal("refused"),
    reason: z.enum(["not_allowed", "changed", "limit", "unavailable"]),
  }),
]);
export type DelegateResult = z.infer<typeof DelegateResult>;
export const DelegationPermission = z.enum([
  "bot.delegate_propose",
  "bot.delegate_create",
  "bot.delegate_configure",
  "bot.manage_unit",
  "bot.configure",
  "bot.manage",
]);
export const DelegationRuleView = z.strictObject({
  subjectKind: z.enum(["user", "agent"]),
  permission: DelegationPermission,
  ruleId: Id.nullable(),
  state: z.enum(["missing", "allowed", "denied", "unavailable"]),
});
export const DelegationMandate = z.strictObject({
  id: Id,
  revision: ReviewRevision,
  requester: ReviewIdentity,
  actor: ReviewIdentity,
  selection: DelegationSelection,
  unitId: Id.nullable(),
  scopeName: ReviewLabel,
  unitName: ReviewLabel.optional(),
  fields: DelegationFields,
  permissionsReady: z.boolean(),
  expiresAt: IsoDateTime,
  status: z.enum(["requested", "active", "revoked", "declined", "expired"]),
  commitment: ReviewDigest,
  permissions: z.array(DelegationRuleView).max(8),
});
export type DelegationMandate = z.infer<typeof DelegationMandate>;
export const DelegationMandates = z.strictObject({ items: z.array(DelegationMandate) });
export const RevokeDelegation = z.strictObject({ revision: ReviewRevision });
export const ConfirmDelegation = RevokeDelegation.extend({ commitment: ReviewDigest });
export const DelegateDecision = z.strictObject({
  outcome: z.enum(["approved", "denied"]),
  scope: z.literal("once").optional(),
  actionHash: ReviewDigest,
});
export const DelegationReview = z
  .strictObject({
    requester: ReviewIdentity,
    actor: ReviewIdentity,
    targetId: Id,
    unitId: Id.nullable(),
    scopeName: ReviewLabel,
    expiresAt: IsoDateTime,
    change: z.discriminatedUnion("operation", [
      z.strictObject({
        operation: z.literal("create"),
        after: values,
        username: AgentUsername,
        owner: ReviewIdentity.nullable(),
        modelProvider: ModelProviderKind.exclude(["openai-codex"]),
        modelId: ModelId.pipe(ReviewLabel),
        instructions: z.literal(DELEGATION_INSTRUCTIONS),
        templateVersion: z.literal(1),
        capabilities: z.tuple([]),
        status: z.literal("provisioning"),
      }),
      z.strictObject({
        operation: z.literal("configure"),
        // Display-only context for the immutable target. No additional person is disclosed.
        username: AgentUsername.pipe(ReviewLabel),
        unitName: ReviewLabel.nullable(),
        ownerAssignment: z.enum(["requester", "another_member", "none"]),
        before: values,
        after: values,
      }),
    ]),
  })
  .refine(
    ({ targetId, actor, unitId, change }) =>
      targetId !== actor.id &&
      (change.operation === "create" || (unitId === null) === (change.unitName === null)) &&
      (change.operation === "create" ||
        change.before.name !== change.after.name ||
        change.before.description !== change.after.description),
  );
export type DelegationReview = z.infer<typeof DelegationReview>;

export const DelegationPolicyRevision = z.strictObject({ revision: ReviewRevision });
/** Both confirmation surfaces hash the same closed set, never the contents of the request object. */
export function delegationRuleChoices(r: CreatePermissionRuleRequest, removalId?: string) {
  const rule = {
    subjectKind: r.subjectKind,
    subjectId: r.subjectId,
    scopeUnitId: r.scopeUnitId,
    permission: r.permission,
    effect: r.effect,
    tool: r.tool,
    pathPrefix: r.pathPrefix,
  };
  return removalId === undefined
    ? { operation: "create", rule }
    : { operation: "remove", rule, ruleId: removalId };
}

export function delegationConfirmationChoices(m: DelegationMandate) {
  return {
    requesterId: m.requester.id,
    agentId: m.actor.id,
    selection: m.selection,
    unitId: m.unitId,
    fields: m.fields,
    expiresAt: m.expiresAt,
    commitment: m.commitment,
  };
}
