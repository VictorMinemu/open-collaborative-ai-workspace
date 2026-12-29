import { z } from "zod";
import { Id, IsoDateTime } from "./common";
import { UnitRole } from "./permissions";

export const CoordinationKind = z.enum(["notice", "question", "request"]);
export const CoordinationState = z.enum([
  "delivered",
  "requested",
  "accepted",
  "declined",
  "submitted",
  "verified",
  "withdrawn",
  "acknowledged",
  "alternative",
  "at_risk",
  "answered",
]);
export const CoordinationContent = z
  .strictObject({
    recipientId: Id,
    kind: CoordinationKind,
    subject: z.string().trim().min(1).max(800),
    dueAt: IsoDateTime.nullable(),
    routing: z.strictObject({ unitId: Id, unitName: z.string().min(1).max(80), role: UnitRole }).optional(),
  })
  .refine((x) => x.kind !== "notice" || x.dueAt === null, "Notices cannot impose deadlines");
export type CoordinationContent = z.infer<typeof CoordinationContent>;
export const CoordinationCreate = CoordinationContent.safeExtend({
  requestId: Id,
  draftVersion: z.int().positive().optional(),
});
export type CoordinationCreate = z.infer<typeof CoordinationCreate>;
export const CoordinationAction = z.enum([
  "acknowledge",
  "accept",
  "decline",
  "withdraw",
  "submit",
  "verify",
  "revise",
  "counter",
  "reschedule",
  "keep",
  "approve",
  "answer",
]);
export type CoordinationAction = z.infer<typeof CoordinationAction>;
export const CoordinationDecision = z
  .strictObject({
    version: z.int().positive(),
    action: CoordinationAction,
    proposedDueAt: IsoDateTime.optional(),
    note: z.string().trim().max(1200).default(""),
  })
  .refine(
    (x) => (x.action === "reschedule" ? !!x.proposedDueAt : !x.proposedDueAt || x.action === "counter"),
    "Only a date proposal can change the deadline",
  )
  .refine(
    (x) =>
      ["submit", "revise", "counter", "reschedule", "answer"].includes(x.action)
        ? x.note.length > 0
        : x.note.length === 0,
    "Include a result or proposed change only when needed",
  );
export type CoordinationDecision = z.infer<typeof CoordinationDecision>;
export const CoordinationEvent = z.strictObject({
  action: CoordinationAction,
  at: IsoDateTime,
  note: z.string(),
  actorId: Id,
  proposedDueAt: IsoDateTime.optional(),
  agreedDueAt: IsoDateTime.optional(),
});
export const CoordinationCase = z.strictObject({
  /** Private receipt correlation, never exposed to the recipient. */
  senderRequestId: Id.optional(),
  id: Id,
  senderId: Id,
  recipientId: Id,
  subject: z.string(),
  kind: CoordinationKind,
  dueAt: IsoDateTime.nullable(),
  state: CoordinationState,
  version: z.int().positive(),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  events: z.array(CoordinationEvent),
});
export type CoordinationCase = z.infer<typeof CoordinationCase>;
export const CoordinationPage = z.strictObject({
  page: z.coerce.number().int().min(0).max(1000000).default(0),
});
export const CoordinationInbox = z.strictObject({ cases: z.array(CoordinationCase), more: z.boolean() });

export type CoordinationInbox = z.infer<typeof CoordinationInbox>;

// A counter-offer is conditional. Approval binds both parties to exactly the reviewed alternative.
const transitions: Partial<
  Record<
    CoordinationCase["state"],
    {
      sender?: Partial<Record<CoordinationAction, CoordinationCase["state"]>>;
      recipient?: Partial<Record<CoordinationAction, CoordinationCase["state"]>>;
    }
  >
> = {
  delivered: { recipient: { acknowledge: "acknowledged" } },
  requested: {
    recipient: { accept: "accepted", decline: "declined", counter: "alternative", answer: "answered" },
    sender: { withdraw: "withdrawn" },
  },
  alternative: { sender: { approve: "accepted", withdraw: "withdrawn" }, recipient: { decline: "declined" } },
  accepted: { recipient: { submit: "submitted", reschedule: "at_risk", answer: "answered" } },
  at_risk: {
    sender: { approve: "accepted", keep: "accepted" },
    recipient: { submit: "submitted", answer: "answered" },
  },
  submitted: { sender: { verify: "verified", revise: "accepted" } },
};
export function coordinationActions(
  c: Pick<CoordinationCase, "senderId" | "recipientId" | "state">,
  userId: string,
) {
  const step = transitions[c.state];
  return (
    (userId === c.senderId ? step?.sender : userId === c.recipientId ? step?.recipient : undefined) ?? {}
  );
}

// The original creation payload remains immutable for idempotent retries.
export function agreedDeadline(events: CoordinationCase["events"], original: string | null) {
  return events.findLast((e) => e.agreedDueAt)?.agreedDueAt ?? (original && new Date(original).toISOString());
}

export const CoordinationBrief = z.strictObject({
  direction: z.enum(["incoming", "outgoing"]),
  subject: z.string().max(800),
  state: z.string().max(24),
  dueAt: z.iso.datetime().nullable(),
  updates: z
    .array(
      z.strictObject({
        by: z.enum(["me", "teammate"]),
        action: z.string().max(24),
        note: z.string().max(1200),
      }),
    )
    .max(6),
});
export type CoordinationBrief = z.infer<typeof CoordinationBrief>;
export const BRIEF_REQUEST = "Prepare a private brief with options and a draft reply. Do not take action.";
