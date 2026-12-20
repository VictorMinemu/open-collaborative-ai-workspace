import { canonicalJson, InventoryResult } from "@ocw/contracts";
import { z } from "zod";

/** Protocol v1 of the operator-reviewed availability adapter. Never accept a server-selected variant. */
export const inventoryToolSchema = {
  type: "object",
  properties: { id: { type: "integer", minimum: 1, maximum: 2147483647 } },
  required: ["id"],
  additionalProperties: false,
};
const inventoryEnvelope = z.strictObject({
  content: z.tuple([z.strictObject({ type: z.literal("text"), text: z.string().max(64) })]),
  isError: z.literal(false).optional(),
});
/** Accept only a two-value protocol. In particular, don't collapse duplicate keys or join multiple parts. */
export function inventoryOutput(raw: unknown) {
  const message = inventoryEnvelope.safeParse(raw);
  if (!message.success) return null;
  const match = /^\s*\{\s*"available"\s*:\s*(true|false)\s*\}\s*$/.exec(message.data.content[0].text);
  return match ? InventoryResult.parse({ available: match[1] === "true" }) : null;
}
export function reviewedInventoryTool(tool: {
  name: string;
  inputSchema: object | null;
  readOnly: boolean;
  destructive: boolean;
}) {
  return (
    tool.name === "read_record" &&
    tool.readOnly === true &&
    tool.destructive === false &&
    !!tool.inputSchema &&
    canonicalJson(tool.inputSchema) === canonicalJson(inventoryToolSchema)
  );
}
