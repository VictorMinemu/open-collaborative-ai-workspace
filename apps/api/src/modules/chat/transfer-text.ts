import { TRANSFER_LIMITS, TransferText } from "@ocw/contracts";
import { z } from "zod";

const plainPart = z.strictObject({ type: z.literal("text"), text: TransferText });
export function transferText(value: unknown): string | null {
  const parsed = TransferText.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** Input must already be visible to the authenticated sender. Ignore all structured or hidden parts. */
export function visibleTransferParts(parts: unknown): string[] {
  if (!Array.isArray(parts)) return [];
  const result: string[] = [];
  for (const part of parts.slice(0, 100)) {
    const parsed = plainPart.safeParse(part);
    if (parsed.success) result.push(parsed.data.text);
    if (result.length === TRANSFER_LIMITS.excerpts) break;
  }
  return result;
}
