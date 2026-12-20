import { z } from "zod";

export const usageActivities = ["chat", "agents", "work_zone", "private", "meetings", "dictation"] as const;
export const usageBackends = [
  "mock",
  "org_key",
  "chatgpt_plan",
  "pool_chatgpt",
  "pool_claude",
  "runtime",
  "self_hosted",
  "unknown",
] as const;
const name = z
  .string()
  .max(200)
  .regex(/^[a-z0-9][a-z0-9_.:@+~/-]*$/iu);
const filters = z.strictObject({
  model: name.optional(),
  provider: name.optional(),
  backend: z.enum(usageBackends).optional(),
  activity: z.enum(usageActivities).optional(),
});
export const PersonalUsageQuery = filters.extend({ from: z.iso.date(), until: z.iso.date() }).refine(
  (q) => {
    const days = (Date.parse(q.until) - Date.parse(q.from)) / 86_400_000;
    return days >= 1 && days <= 90;
  },
  { message: "Choose 1 to 90 calendar days in UTC" },
);
export type PersonalUsageQuery = z.infer<typeof PersonalUsageQuery>;

// Integer amounts are decimal strings over JSON. null means that no amount was recorded.
const count = z.string().regex(/^(0|[1-9][0-9]{0,40})$/);
export const UsageTotal = z.strictObject({
  calls: count,
  otherRecords: count,
  inputTokens: count,
  outputTokens: count,
  cachedInputTokens: count,
  reasoningTokens: count,
  costMicrosUsd: count.nullable(),
  estimatedMicrosUsd: count.nullable(),
  audioMs: count,
});
export type UsageTotal = z.infer<typeof UsageTotal>;
export const UsageGroup = filters.required().extend({
  priceRef: z.string().max(240).nullable(),
  category: z.enum(["metered", "subscription", "synthetic", "unknown", "self_hosted"]),
  coverage: z.enum([
    "measured",
    "estimated",
    "partial",
    "aggregate",
    "historical",
    "unavailable",
    "in_doubt",
    "pending",
  ]),
  total: UsageTotal,
});
export type UsageGroup = z.infer<typeof UsageGroup>;
export const UsageBudget = z.strictObject({
  kind: z.enum(["org_cost", "org_requests", "plan_requests"]),
  limit: count.nullable(),
  used: count.nullable(),
  state: z.enum(["disabled", "no_budget", "exhausted", "unmeasured", "active"]),
  band: z.union([z.literal(80), z.literal(95), z.null()]),
});
export type UsageBudget = z.infer<typeof UsageBudget>;
export const PersonalUsage = z.strictObject({
  from: z.iso.date(),
  until: z.iso.date(),
  total: UsageTotal,
  groups: z.array(UsageGroup),
  today: z.strictObject({
    day: z.iso.date(),
    resetsAt: z.iso.datetime(),
    limits: z.array(UsageBudget).max(3),
  }),
});
export type PersonalUsage = z.infer<typeof PersonalUsage>;
