import { z } from "zod";

/** Ephemeral wire types. A lease is neither a conversation nor a reusable access token. */
const LeaseId = z.uuid().brand<"PrivateLease">();
const GenerationId = z.uuid().brand<"PrivateGeneration">();
const reviewId = z.string().regex(/^[a-f0-9]{64}$/u);
const label = z.string().trim().min(1).max(300);
const encoder = new TextEncoder();
export const PRIVATE_ENTRY_BYTES = 16 * 1024;
export const PRIVATE_TEXT_BYTES = 64 * 1024;
export const PRIVATE_AUTHORITY_MS = 5000;
export const PrivateOffer = z.discriminatedUnion("available", [
  z.strictObject({ available: z.literal(false) }),
  z.strictObject({
    available: z.literal(true),
    reviewId,
    model: label,
    processor: label,
    retention: label,
    location: z.enum(["self_hosted", "remote", "synthetic"]),
  }),
]);
export type PrivateOffer = z.infer<typeof PrivateOffer>;
export const PrivateOpen = z.strictObject({ reviewId });
export const PrivateStatus = z.strictObject({ leaseId: LeaseId });
export const PrivateStop = PrivateStatus.extend({ generationId: GenerationId });
export const PrivateLease = z
  .strictObject({
    leaseId: LeaseId,
    serverNow: z.iso.datetime(),
    openedAt: z.iso.datetime(),
    expiresAt: z.iso.datetime(),
    state: z.enum(["open", "ended"]),
    generationId: GenerationId.nullable(),
  })
  .refine((l) => l.state === "open" || l.generationId === null);
export type PrivateLease = z.infer<typeof PrivateLease>;
const Entry = z.strictObject({
  role: z.enum(["user", "assistant"]),
  text: z
    .string()
    .min(1)
    .max(PRIVATE_ENTRY_BYTES)
    .refine((t) => t.trim().length > 0 && encoder.encode(t).length <= PRIVATE_ENTRY_BYTES),
});
export type PrivateEntry = z.infer<typeof Entry>;
export const PrivateTurn = PrivateStatus.extend({
  requestId: z.uuid().brand<"PrivateRequest">(),
  dialogue: z
    .array(Entry)
    .min(1)
    .max(32)
    .refine(
      (rows) =>
        rows.length % 2 === 1 &&
        rows.every((r, i) => r.role === (i % 2 === 0 ? "user" : "assistant")) &&
        rows.reduce((n, r) => n + encoder.encode(r.text).length, 0) <= PRIVATE_TEXT_BYTES,
    ),
});
export type PrivateTurn = z.infer<typeof PrivateTurn>;
export const PrivateFrame = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("started"), generationId: GenerationId }),
  z.strictObject({
    type: z.literal("delta"),
    text: z
      .string()
      .min(1)
      .max(PRIVATE_TEXT_BYTES)
      .refine((t) => encoder.encode(t).length <= PRIVATE_TEXT_BYTES),
  }),
  z.strictObject({ type: z.literal("stopped") }),
  z.strictObject({ type: z.literal("done") }),
  z.strictObject({
    type: z.literal("error"),
    code: z.enum(["unavailable", "interrupted", "limit", "ended"]),
  }),
]);
export type PrivateFrame = z.infer<typeof PrivateFrame>;
