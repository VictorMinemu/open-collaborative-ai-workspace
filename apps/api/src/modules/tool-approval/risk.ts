import {
  CanonicalJsonError,
  canonicalJson,
  detectSensitive,
  hasBlockingFinding,
  NamedApprovalTool,
  TOOL_APPROVAL_LIMITS,
} from "@ocw/contracts";

import {
  actionTypeFor,
  forbiddenAction as forbidden,
  unrestrictedMode,
  approvalWords as words,
} from "../../lib/approval-actions";

export { actionTypeFor } from "../../lib/approval-actions";

/** The one-time review persists the canonical action too. Refuse recognized secrets before
 * creating either its record or its card. A masked value would no longer bind the exact call. */
export function reviewableArguments(
  args: Record<string, unknown>,
): { canonical: string } | { reason: "arguments_invalid" | "arguments_too_large" } {
  let canonical: string;
  try {
    canonical = canonicalJson(args);
  } catch (err) {
    if (err instanceof CanonicalJsonError) return { reason: "arguments_invalid" };
    throw err;
  }
  if (Buffer.byteLength(canonical, "utf8") > TOOL_APPROVAL_LIMITS.argumentsBytes)
    return { reason: "arguments_too_large" };
  if (hasBlockingFinding(detectSensitive(canonical).findings)) return { reason: "arguments_invalid" };
  return { canonical };
}

export function asksByDefault(tool: string): boolean {
  return !["read", "write", "other"].includes(actionTypeFor(tool));
}

const LOCAL_TOOL =
  /^(get|read|list|find|search|lookup|write|create|update|edit|append|save|add|tag)_(note|notes|task|tasks|label|labels|draft|drafts|document|documents|bookmark|bookmarks|record|records|file|files|event|events|contact|contacts|message|messages|calendar|calendars|issue|issues|item|items)$/;
const SEND_TOOL = /^(send_(email|mail|message)|post_message|publish_(post|document)|share_(document|file))$/;
const DESTINATION =
  /(?:^|_)(?:to|cc|bcc|recipient[s]?|destination|target|email|address|channel|domain|url|host|website|site|endpoint|webhook|phone|contact|audience)(?:_|$)/;
// A harmless tool label cannot make a free-form command envelope safe. Keep a positive vocabulary
// of ordinary data fields. Unknown or compound operation keys require an individual review.
const DATA_FIELD =
  /^(?:(?:note|task|label|draft|document|record|message|event|calendar|contact|issue|folder|file|item|bookmark|parent|thread|project)_)?(?:id|ids|text|title|description|name|body|content|subject|summary|note|notes|message|draft|date|start|end|due|due_date|time|timezone|color|tag|tags|label|labels|query|limit|offset|page|cursor|sort|priority|completed|items|filename|format)$/;
// Ordinary data fields can also contain pasted credentials. Deny assignment syntax even when
// the value is too short to match the shared high-confidence secret detector.
const INLINE_CREDENTIAL =
  /\b(?:passwd|password|passcode|contraseña|authorization|cookie|(?:access[ _-]?|refresh[ _-]?|id[ _-]?)?token|(?:api|private)[ _-]?key|(?:client[ _-]?)?secret)["']?\s*[:=]\s*\S/iu;
const ADDRESS_FIELD =
  /^(?:to|cc|bcc|recipient|recipients|destination|target|email|email_address|address|channel|domain|url|host|website|site|endpoint|webhook|phone|contact|audience)(?:_id)?$/;

/** Only explicit logical tools whose semantics we support. A destructive annotation can only restrict this list. */
export function eligibleToolName(tool: string): boolean {
  if (!NamedApprovalTool.safeParse(tool).success) return false;
  const name = words(tool);
  return !forbidden(name) && (LOCAL_TOOL.test(name) || SEND_TOOL.test(name));
}

type Block = "outside" | "deletion" | "restricted" | "new_destination" | "unknown";

/** The caller proves a destination from a prior successful, manually approved exact call on this account. */
export function preapprovalBlock(input: {
  tool: string;
  args: Record<string, unknown>;
  outside: boolean;
  destructive: boolean;
  knownDestination: boolean;
}): Block | null {
  if (input.outside) return "outside";
  if (input.destructive || actionTypeFor(input.tool) === "delete") return "deletion";
  if (!eligibleToolName(input.tool)) return "unknown";
  const send = SEND_TOOL.test(words(input.tool));
  let destination = false;
  let addressable = false;
  function inspect(value: unknown, depth: number): boolean {
    if (depth > 32) return false;
    if (typeof value === "string") {
      if (/(?:\w+:\/\/|www\.|[^\s@]+@[^\s@]+|(?:^|\s)[a-z0-9-]+\.[a-z]{2,}(?:\b|\/))/iu.test(value))
        destination = true;
      if (unrestrictedMode(words(value)) || INLINE_CREDENTIAL.test(value)) return false;
      const { findings } = detectSensitive(value);
      return (
        !hasBlockingFinding(findings) && !findings.some((f) => f.kind === "payment_card" || f.kind === "iban")
      );
    }
    if (Array.isArray(value)) return value.every((x) => inspect(x, depth + 1));
    if (value && typeof value === "object") {
      for (const [raw, v] of Object.entries(value)) {
        const key = words(raw);
        if (
          !/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(raw) ||
          raw.includes("__") ||
          forbidden(key) ||
          !(DATA_FIELD.test(key) || ADDRESS_FIELD.test(key))
        )
          return false;
        if (DESTINATION.test(key)) {
          destination = true;
          if (
            depth === 0 &&
            /^(to|recipient|recipients|channel|channel_id|destination|target|url|email)$/.test(key) &&
            (typeof v === "string"
              ? !!v.trim()
              : Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" && !!x.trim()))
          )
            addressable = true;
        }
        if (!inspect(v, depth + 1)) return false;
      }
    }
    return true;
  }
  if (!inspect(input.args, 0)) return "restricted";
  if (send && !addressable) return "unknown";
  if ((send || destination) && !input.knownDestination) return "new_destination";
  return null;
}
