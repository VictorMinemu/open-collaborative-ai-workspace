import { z } from "zod";
import { hasChatSecret } from "./chat-secret";
import { Id, IsoDateTime } from "./common";
import { CoordinationState } from "./coordination";

const safe = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((s) => !hasChatSecret(s) && !/\p{Cc}/u.test(s));
const version = z.int().positive();
export const CompanyStep = z.strictObject({
  stage: z.int().min(1).max(8),
  role: safe(80),
  work: safe(480),
  hours: z.int().min(1).max(720),
  when: z.enum(["internal", "external", "always"]),
});
export type CompanyStep = z.infer<typeof CompanyStep>;
export const CompanySteps = z
  .array(CompanyStep)
  .min(1)
  .max(12)
  .refine(
    (steps) =>
      steps.some((s) => s.when === "always") &&
      steps.every((s, i) =>
        i === 0 ? s.stage === 1 : s.stage === steps[i - 1]!.stage || s.stage === steps[i - 1]!.stage + 1,
      ),
    "Use consecutive stages and at least one shared step",
  );
export function applicableSteps(steps: CompanyStep[], variant: "internal" | "external") {
  return steps.filter((s) => s.when === "always" || s.when === variant);
}
export const CompanyDefinition = z.strictObject({
  id: Id,
  name: safe(100),
  unitId: Id.nullable(),
  version,
  editions: z.array(CompanySteps).min(1).max(100),
});
export type CompanyDefinition = z.infer<typeof CompanyDefinition>;
const runStep = CompanyStep.extend({ recipientId: Id, caseId: Id.nullable(), previous: z.array(Id) });
export type DepartmentStep = z.infer<typeof runStep>;
const status = z.enum(["active", "blocked", "completed", "recovery", "cancelled"]);
export type DepartmentStatus = z.infer<typeof status>;
const variant = z.enum(["internal", "external"]);
export const DepartmentRun = z.strictObject({
  id: Id,
  name: safe(100),
  definitionId: Id,
  definitionVersion: version,
  reference: safe(150),
  variant,
  version,
  status,
  receipt: safe(500).nullable(),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  steps: z.array(
    runStep.extend({
      state: CoordinationState.nullable(),
      caseVersion: version.nullable(),
      dueAt: IsoDateTime.nullable(),
    }),
  ),
});
export type DepartmentRun = z.infer<typeof DepartmentRun>;
export const CompanyDesk = z.strictObject({
  scopes: z.array(z.strictObject({ id: Id.nullable(), name: z.string(), canPublish: z.boolean() })),
  definitions: z.array(CompanyDefinition),
  runs: z.array(DepartmentRun),
});
export type CompanyDesk = z.infer<typeof CompanyDesk>;
const target = { runId: Id, version };
export const CompanyAction = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("publish"),
    name: safe(100),
    unitId: Id.nullable(),
    version: z.int().nonnegative(),
    steps: CompanySteps,
  }),
  z.strictObject({
    action: z.literal("start"),
    definitionId: Id,
    version,
    requestId: Id,
    reference: safe(150),
    variant,
    recipients: z.array(Id).min(1).max(12),
  }),
  z.strictObject({
    action: z.literal("replace"),
    ...target,
    index: z.int().min(0).max(11),
    recipientId: Id,
    caseVersion: version.nullable(),
  }),
  z.strictObject({ action: z.literal("resume"), ...target }),
  z.strictObject({
    action: z.literal("cancel"),
    ...target,
    caseVersions: z.array(version.nullable()).max(12),
  }),
  z.strictObject({ action: z.literal("reconcile"), ...target, receipt: safe(500) }),
]);
export type CompanyAction = z.infer<typeof CompanyAction>;
