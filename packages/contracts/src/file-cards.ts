import { z } from "zod";
import { Id, IsoDateTime } from "./common";
import { CardFileRef } from "./files";

const Title = z.string().min(1).max(512);
const fields = { id: Id, title: Title };
export const AutomationCardFile = z.strictObject({
  ...fields,
  kind: z.literal("automation"),
  reminder: z.string().optional(),
  chat: z.string().optional(),
  ended: z.boolean().optional(),
  schedule: z.string(),
  next: z.array(IsoDateTime).max(3),
  model: z.string().nullable(),
  notify: z.boolean(),
  permissions: z.array(z.string()),
  lastRun: z.strictObject({ status: z.string().min(1).max(40), at: IsoDateTime }).nullable(),
  conversationId: Id.nullable(),
  enabled: z.boolean(),
});
/** The account lines of a service's card; past it, the last line counts the rest (ADR-0191). */
export const CONNECTOR_CARD_ACCOUNTS_MAX = 50;
export const ConnectorCardFile = z.strictObject({
  ...fields,
  kind: z.literal("connector"),
  host: z.string().optional(),
  organizationAccount: z.boolean().optional(),
  breakdown: z.string().optional(),
  approvals: z.string().optional(),
  status: z.string(),
  accounts: z
    .array(z.strictObject({ label: z.string(), isDefault: z.boolean() }))
    .max(CONNECTOR_CARD_ACCOUNTS_MAX),
  tools: z.int().nonnegative(),
  asks: z.int().nonnegative(),
});
export const SkillCardFile = z.strictObject({
  ...fields,
  kind: z.literal("skill"),
  body: z.string().optional(),
  seq: z.int().positive().optional(),
  owner: z.string().optional(),
  description: z.string(),
  scope: z.string(),
  version: z.string(),
  versionId: Id,
  label: z.string(),
  required: z.boolean(),
  allowedTools: z.array(z.string()),
  files: z.array(z.string()),
});
export const CardFile = z.discriminatedUnion("kind", [AutomationCardFile, ConnectorCardFile, SkillCardFile]);
export type CardFile = z.infer<typeof CardFile>;
export const CardListEntry = z.strictObject({
  ...fields,
  kind: z.enum(["automation", "connector", "skill"]),
  trailing: z.strictObject({ kind: z.enum(["schedule", "status", "version"]), value: z.string() }),
  ref: CardFileRef,
});
export type CardListEntry = z.infer<typeof CardListEntry>;
export const CardListAnswer = z.strictObject({ entries: z.array(CardListEntry) });
export const CardTextAnswer = z.strictObject({ text: z.string() });
export function cardFileName(title: string): string {
  return (
    (title
      .replace(/[\\/\p{Cc}\p{Cf}]/gu, " ")
      .trim()
      .slice(0, 250) || "Untitled") + ".card"
  );
}
