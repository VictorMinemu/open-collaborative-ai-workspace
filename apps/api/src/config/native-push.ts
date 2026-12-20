import { z } from "zod";
import type { SecretReference } from "../lib/secret-store";

type OperatorReference = Extract<SecretReference, { provider: "env" | "file" }>;
const reference = z.discriminatedUnion("provider", [
  z.strictObject({ provider: z.literal("env"), key: z.string().regex(/^[A-Z][A-Z0-9_]{0,126}$/u) }),
  z.strictObject({
    provider: z.literal("file"),
    path: z
      .string()
      .min(1)
      .max(512)
      .regex(/^[^\p{Cc}]+$/u),
  }),
]) satisfies z.ZodType<OperatorReference>;

/** Configuration may name a single server-managed signer, never supply a
 * private key, client secret, arbitrary provider origin or database handle. */
export const nativeReference = z.preprocess((value) => {
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string" || value.length > 1024) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}, reference.optional());
export type NativeReference = z.infer<typeof reference>;
