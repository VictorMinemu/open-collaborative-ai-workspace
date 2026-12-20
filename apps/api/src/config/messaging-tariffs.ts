import { ExternalModel, modelRefKey } from "@ocw/contracts";
import { z } from "zod";

const Units = z.int().nonnegative().max(10_000_000);
const Amount = z.int().nonnegative().max(1_000_000_000_000);
const Rate = z.int().positive().max(1_000_000_000);
export const ExternalTariff = z
  .strictObject({
    revision: z.int32().positive(),
    model: ExternalModel,
    providerRevision: z.string().regex(/^[a-zA-Z0-9.\-_:]{1,128}$/),
    from: z.iso.datetime(),
    until: z.iso.datetime(),
    maxInput: Units.min(1),
    maxOutput: Units.min(1).max(4096),
    maxReasoning: Units,
    overhead: Amount,
    inputPerMillion: Amount,
    outputPerMillion: Amount,
    reasoningPerMillion: Amount,
    conversionNumerator: Rate,
    conversionDenominator: Rate,
    selfHosted: z.boolean(),
  })
  .refine(
    (t) =>
      Date.parse(t.from) < Date.parse(t.until) &&
      (t.selfHosted ||
        (t.inputPerMillion > 0 && t.outputPerMillion > 0 && (!t.maxReasoning || t.reasoningPerMillion > 0))),
  )
  .refine((t) =>
    Number.isSafeInteger(costOf(t, { input: t.maxInput, output: t.maxOutput, reasoning: t.maxReasoning })),
  );
export type ExternalTariff = z.infer<typeof ExternalTariff>;
export type ExternalUsage = { input: number; output: number; reasoning: number };
type Price = {
  overhead: number;
  inputPerMillion: number;
  outputPerMillion: number;
  reasoningPerMillion: number;
  conversionNumerator: number;
  conversionDenominator: number;
};
export function costOf(t: Price, u: ExternalUsage) {
  if (![u.input, u.output, u.reasoning].every((v) => Number.isSafeInteger(v) && v >= 0))
    throw new Error("Invalid billable units");
  const raw =
    BigInt(t.overhead) * 1000000n +
    BigInt(u.input) * BigInt(t.inputPerMillion) +
    BigInt(u.output) * BigInt(t.outputPerMillion) +
    BigInt(u.reasoning) * BigInt(t.reasoningPerMillion);
  const divisor = 1000000n * BigInt(t.conversionDenominator);
  return Number((raw * BigInt(t.conversionNumerator) + divisor - 1n) / divisor);
}
export const MessagingTariffs = z
  .string()
  .max(131072)
  .default("")
  .transform((s, ctx) => {
    try {
      return JSON.parse(s || "[]") as unknown;
    } catch {
      ctx.addIssue({ code: "custom", message: "Invalid tariff table" });
      return z.NEVER;
    }
  })
  .pipe(
    z
      .array(ExternalTariff)
      .max(128)
      .refine((rows) => {
        const seen = new Map<string, ExternalTariff>();
        for (const t of [...rows].sort((a, b) => Date.parse(a.from) - Date.parse(b.from))) {
          const key = modelRefKey(t.model),
            previous = seen.get(key);
          if (
            previous &&
            (previous.revision >= t.revision || Date.parse(previous.until) > Date.parse(t.from))
          )
            return false;
          seen.set(key, t);
        }
        return true;
      }),
  );
