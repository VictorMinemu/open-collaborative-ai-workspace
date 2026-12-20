import { z } from "zod";

const label = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .regex(/^[^\p{Cc}\p{Cf}]+$/u);
const Review = z
  .strictObject({
    provider: z.enum(["openai-compatible", "openai", "anthropic", "mock"]),
    endpoint: z.url().max(1024),
    modelId: label,
    location: z.enum(["self_hosted", "remote", "synthetic"]),
    processor: label,
    retention: label,
    basis: label,
    validUntil: z.iso.datetime(),
    providerStoresContent: z.literal(false),
    proxyStoresContent: z.literal(false),
    tracing: z.literal(false),
  })
  .refine((row) => {
    const url = URL.parse(row.endpoint);
    if (
      !url ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.href.replace(/\/$/u, "") !== row.endpoint
    )
      return false;
    if (row.provider === "mock")
      return (
        row.location === "synthetic" &&
        url.protocol === "http:" &&
        ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)
      );
    return row.location !== "synthetic" && url.protocol === "https:";
  });
export type PrivateReview = z.infer<typeof Review>;
const Reviews = z
  .array(Review)
  .max(32)
  .refine(
    (rows) =>
      new Set(rows.map((r) => JSON.stringify([r.provider, r.endpoint, r.modelId]))).size === rows.length,
  );

/** Invalid operator declarations are refused without printing the declaration or a URL. */
export const privateReviews = z
  .string()
  .max(65536)
  .optional()
  .transform((raw, ctx) => {
    if (!raw) return [];
    try {
      const result = Reviews.safeParse(JSON.parse(raw));
      if (result.success) return result.data;
    } catch {
      /* Keep JSON parser diagnostics out of startup output. */
    }
    ctx.addIssue({
      code: "custom",
      message: "requires a bounded list of reviewed non-retaining inference endpoints",
    });
    return z.NEVER;
  });
