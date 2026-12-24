import { z } from "zod";
import { SourceOption } from "./background";
import { Id } from "./common";

const caseVersion = z.int().positive();
const version = z.int().nonnegative();
const sourceVersion = z.union([Id, z.string().regex(/^[1-9][0-9]{0,9}$/)]).nullable();
const selection = { agentId: Id, source: SourceOption.omit({ label: true }), caseVersion };
export const SourceProofCommand = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("preview"), ...selection }),
  z.strictObject({ action: z.literal("bind"), ...selection, version, sourceVersion, matched: z.boolean() }),
  z.strictObject({ action: z.literal("withdraw"), caseVersion, version: z.int().positive() }),
]);
export type SourceProofCommand = z.infer<typeof SourceProofCommand>;

// Neither side receives another participant's binding. No free-form payload or assertion of delivery.
export const SourceProof = z.discriminatedUnion("status", [
  z.strictObject({ status: z.enum(["unbound", "unavailable"]), version, caseVersion }),
  z.strictObject({
    status: z.enum(["observed", "pending", "changed"]),
    source: SourceOption,
    sourceVersion,
    version,
    caseVersion,
  }),
]);
export type SourceProof = z.infer<typeof SourceProof>;
