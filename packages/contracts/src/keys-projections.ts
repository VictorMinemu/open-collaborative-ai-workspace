import { z } from "zod";
import { hasChatSecret } from "./chat-secret";

/** The complete result visible outside a private action. Detail is fetched through the person's own route. */
export const KeyPublicStatus = z.strictObject({
  status: z.enum([
    "pending",
    "completed",
    "declined",
    "unavailable",
    "unknown",
    "manual",
    "cancelled",
    "expired",
  ]),
});
export type KeyPublicStatus = z.infer<typeof KeyPublicStatus>;

const localPath =
  /(?:^|[\s"'`(<[=:])(?:file:|[a-z]:[\\/]|\\\\|~?[/.]?[.][\\/]|~?\/[\w.-]+(?:\/|\b)|[\w.-]+[\\/][\w.-]+\.[\w-]{1,12}\b)/iu;
const protectedText =
  /\bk_[a-z2-7]{10}\b|\b(?:bearer|basic)\s+[a-z0-9+/=._-]{8,}|\b(?:api[_-]?key|access[_-]?token|password)\s*[:=]\s*\S+|<(?:script|iframe|object|embed|form|svg|img|link|style|video|audio|meta)\b|\b(?:data|javascript|vbscript):|!\[[^\]]*\]\s*\(/iu;

/** A final text-only egress check in addition to each operation's typed, permission-filtered projection. */
export function isSafeWorkspaceText(value: string): boolean {
  if (new TextEncoder().encode(value).length > 16 * 1024 || hasChatSecret(value)) return false;
  const text = value.normalize("NFKC");
  if (localPath.test(text) || protectedText.test(text)) return false;
  if (text.includes("%")) {
    try {
      const decoded = decodeURIComponent(text);
      if (localPath.test(decoded) || protectedText.test(decoded) || hasChatSecret(decoded)) return false;
    } catch {
      if (/%[0-9a-f]{2}/i.test(text)) return false;
    }
  }
  return true;
}
