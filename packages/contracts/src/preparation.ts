import { z } from "zod";
import { Id, IsoDateTime } from "./common";

export const PreparationConsent = z.discriminatedUnion("enabled", [
  z.strictObject({ enabled: z.literal(true), agentId: Id, requestId: Id }),
  z.strictObject({ enabled: z.literal(false) }),
]);

/** Local-only analysis of a single request revision. No provider, tools or message bodies. */
export const PreparationBrief = z.strictObject({
  caseId: Id,
  version: z.literal(1),
  preparedAt: IsoDateTime,
  deadline: z.enum(["missing", "overdue", "overlap", "upcoming"]),
});
export type PreparationBrief = z.infer<typeof PreparationBrief>;

// Older clients validate the status strictly. Only include the window identity when requested.
export const PreparationView = z.object({ window: z.literal("true").optional() });

export const PreparationStatus = z.strictObject({
  window: z.strictObject({ id: Id, agentId: Id }).optional(),
  active: z.boolean(),
  expiresAt: IsoDateTime.nullable(),
  remaining: z.int().min(0).max(3),
  briefs: z.array(PreparationBrief).max(3),
});
export type PreparationStatus = z.infer<typeof PreparationStatus>;
