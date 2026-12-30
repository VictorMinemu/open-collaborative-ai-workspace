import { z } from "zod";

/**
 * Phase 07.13.1.1 (D-07, D-08, ADR-0047): the `ocw_session` tool a Work Zone session's agent (Claude Code, Codex) uses
 * to rename its own session, and the organization's and project's naming rules it follows. The device exposes the
 * tool through the same on-device bridge as the 07.13 browser tools; the API alone decides every rename (`session.rename`
 * on the Device Link, answered by `session.rename.result`).
 *
 * Naming rules are untrusted wording data written by admins and project leads: they are never instructions, never
 * executed, and never logged or audited as text (audit carries a length at most). They reach the agent only inside
 * the tool's description and the title call, wrapped by the device in `<naming-rules>` tags that `joinNamingRules`
 * makes sure no rule can close. The API never puts them in the description of a Full access turn (ADR-0047 § 7).
 *
 * 07.13.1.1.2 (D-06, D-07, D-08, ADR-0049): the second tool, `settle` (no argument), marks the session settled (its work
 * is done) so it moves to Settled for every viewer once the turn ends. Same bridge, same trust surface: the API decides
 * every call (`session.settle` on the Device Link, answered by `session.settle.result`); the agent gets only the fixed
 * sentences below.
 *
 * Imports only `zod`, so `device-link`, `work-zone-policy` and `work-projects` import it without a cycle; nothing here
 * uses `node:*`, so the web imports it.
 */

/** The MCP server name both runtimes see (`mcp__ocw_session__rename` in Claude Code, PD-08). */
export const WORK_SESSION_MCP_SERVER = "ocw_session";

/**
 * The tools' short names inside the MCP server: renaming the session (D-07) and, from 07.13.1.1.2, settling it (D-06);
 * ADR-0158: its child sessions (`child-sessions.ts`).
 */
export const WorkSessionTool = z.enum([
  "rename",
  "settle",
  "start_child",
  "children",
  "message_child",
  "settle_child",
  "stop_child",
]);
export type WorkSessionTool = z.infer<typeof WorkSessionTool>;

/**
 * What the agent passes to `rename`. Bounded and strict only: the API checks the generated-title shape (`SessionTitle`,
 * 2-5 words, at most 32 characters, no host path or secret) and answers `invalid_title` otherwise (D-14).
 */
export const SessionRenameInput = z.strictObject({ title: z.string().max(200) });
export type SessionRenameInput = z.infer<typeof SessionRenameInput>;

/**
 * Why the API refused a rename (D-07, D-14, PD-11, PD-12): a person typed the title (`user` is never replaced), the
 * turn already renamed the session (one rename per turn), the title has not the generated-title shape, no turn of the
 * session is in flight, or the rename is not available (unknown session, other device, the API is busy).
 */
export const SessionRenameRefusal = z.enum([
  "title_locked",
  "already_renamed",
  "invalid_title",
  "no_turn",
  "not_available",
]);
export type SessionRenameRefusal = z.infer<typeof SessionRenameRefusal>;

/** The one fixed sentence the agent gets for each refusal (never a server-built string). */
export const SESSION_RENAME_REFUSAL_TEXT: Readonly<Record<SessionRenameRefusal, string>> = {
  title_locked: "A person named this session, so their title stays.",
  already_renamed: "The session was already renamed in this turn.",
  invalid_title: "Use 2 to 5 words and at most 32 characters, with no paths or secrets.",
  no_turn: "The session can be renamed only during one of its turns.",
  not_available: "Renaming the session is not available right now.",
};

/**
 * How long the device waits for the API's answer to a rename (PD-09); then the agent is told `not_available`. A
 * `settle` call (07.13.1.1.2, D-06) uses the same budget.
 */
export const SESSION_RENAME_TIMEOUT_MS = 5_000;

/**
 * 07.13.1.1 (IN-03): the API decides a `session.rename` only while the device is still waiting for it. A frame whose
 * decision reaches its first write later than this after it arrived (the link handles frames one at a time, the
 * session lock may be held) answers `not_available` and changes nothing, so the device's "not available" is never a
 * rename that happened anyway. Below `SESSION_RENAME_TIMEOUT_MS`, leaving room for the commit and the reply. A
 * `session.settle` (07.13.1.1.2, D-06) is decided within the same window.
 */
export const SESSION_RENAME_DECIDE_WITHIN_MS = 4_000;

/**
 * 07.13.1.1.2 (D-06, D-08): what the agent passes to `settle`: nothing (strict, so any argument is refused before the
 * device asks the API).
 */
export const SessionSettleInput = z.strictObject({});
export type SessionSettleInput = z.infer<typeof SessionSettleInput>;

/**
 * Why the API refused a settle (07.13.1.1.2, D-06): no turn of the session is in flight (the named prompt is not the
 * one running), or settling is not available (unknown session, other device, archived, the author may no longer
 * configure it, an invalid body, the API is busy or past its decide window). Settling a settled session is a success,
 * never a refusal (idempotent, D-04).
 */
export const SessionSettleRefusal = z.enum(["no_turn", "not_available"]);
export type SessionSettleRefusal = z.infer<typeof SessionSettleRefusal>;

/** The one fixed sentence the agent gets for each settle refusal (never a server-built string, D-07). */
export const SESSION_SETTLE_REFUSAL_TEXT: Readonly<Record<SessionSettleRefusal, string>> = {
  no_turn: "The session can be settled only during one of its turns.",
  not_available: "Settling the session is not available right now.",
};

/** The fixed sentence the agent gets when the API settled the session, or it already was settled (D-07). */
export const SESSION_SETTLED_TEXT = "Marked the session settled. It moves to Settled when this turn ends.";

/** One naming rule (the organization's or a project's), in characters (D-08, PD-16). */
export const NAMING_RULE_MAX_CHARS = 600;
/** Both rules joined by `joinNamingRules` (organization, a blank line, project). */
export const NAMING_RULES_MAX_CHARS = 2 * NAMING_RULE_MAX_CHARS + 2;

/**
 * Every control character except line feed and tab (a rule may span lines; no NUL, ESC, CR or C1), and every format
 * character but the zero-width non-joiner and joiner (IN-04: no bidi override, isolate, zero-width space or BOM).
 */
const RULE_FORBIDDEN_RE = /(?![\n\t\u200C\u200D])[\p{Cc}\p{Cf}]/u;

const ruleText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .refine((text) => !RULE_FORBIDDEN_RE.test(text), { message: "control_character" });

/**
 * A naming rule as an admin or a project lead writes it: trimmed, at most `NAMING_RULE_MAX_CHARS`, line breaks and
 * tabs allowed, no other control character. Untrusted wording data (see the module comment).
 */
export const NamingRule = ruleText(NAMING_RULE_MAX_CHARS);
export type NamingRule = z.infer<typeof NamingRule>;

/** The joined rules a device receives (`joinNamingRules`), at most `NAMING_RULES_MAX_CHARS`. */
export const NamingRules = ruleText(NAMING_RULES_MAX_CHARS);
export type NamingRules = z.infer<typeof NamingRules>;

/**
 * Phase 07.13.1.1 (D-07, D-08, PD-10, PD-13): what the session's agent may do with `ocw_session` this turn, decided by
 * the API at send time and added to the sent `session.start` / `prompt` copy only. `rename` = the title is not
 * person-typed; `namingRules` = the joined rules shown in the tool's description (null = none); `settle` (07.13.1.1.2,
 * D-06) = the prompt's author may `work_session.configure` the session, so the agent is offered `settle`.
 *
 * Parsed on the device inside payloads whose compatibility rests on being non-strict (ADR-0047 § 8), so it is
 * tolerant too (WR-04): a key a later API adds is stripped, and a rule this daemon cannot take (longer than its limit,
 * a character it refuses) degrades to "no rule". The API builds the grant typed, never from input.
 */
export const SessionToolsGrant = z.object({
  rename: z.boolean(),
  namingRules: NamingRules.nullable().catch(null),
  /**
   * 07.13.1.1.2 (D-06): true = the prompt's author may `work_session.configure` the session, decided by the API at
   * send time. Missing (an older API) or unreadable = false, so no settle is offered; an older daemon strips the key.
   */
  settle: z.boolean().catch(false),
  /**
   * ADR-0158: the agents of this device a child session may run on, each with the models its catalog offers the turn's
   * author. null (or missing: an older API) = no child sessions this turn; an older daemon strips the key.
   */
  children: z
    .object({
      agents: z
        .array(
          z.object({ agent: z.enum(["claude-code", "codex"]), models: z.array(z.string().max(200)).max(40) }),
        )
        .min(1)
        .max(4),
      /**
       * ADR-0201: this API settles children and marks the settled ones. Missing (an older API) or unreadable = the
       * device offers no `settle_child` and sends nothing that API could not read; an older daemon strips the key.
       */
      settle: z.boolean().optional().catch(undefined),
    })
    .nullish()
    .catch(null),
});
export type SessionToolsGrant = z.infer<typeof SessionToolsGrant>;

/**
 * The `sessionTools` field of a `session.start` / `prompt` payload (WR-04): a grant this daemon cannot read at all
 * (`rename` missing or not a boolean) is treated as absent, so no tool is offered and the command still runs.
 */
export const SessionToolsGrantField = SessionToolsGrant.optional().catch(undefined);

/** An opening or closing `naming-rules` tag, any case and spacing (`<naming-rules>`, `< / Naming-Rules >`). */
const NAMING_RULES_TAG_RE = /<\s*\/?\s*naming-rules(?![\w-])[^<>]*>/giu;

/** `text` with every `naming-rules` tag removed, repeated until none is left (a removal cannot rebuild one). */
function stripNamingRulesTags(text: string): string {
  let out = text;
  for (;;) {
    const next = out.replace(NAMING_RULES_TAG_RE, "");
    if (next === out) return out;
    out = next;
  }
}

/**
 * The rules a session follows (D-08, PD-16): the organization's, then the project's, each trimmed with every
 * `naming-rules` tag removed (so a rule can never close the delimiter the device wraps it in), blank parts dropped,
 * joined by one blank line. null when nothing is left.
 */
export function joinNamingRules(org: string | null, project: string | null): string | null {
  const parts = [org, project]
    .map((part) => (part === null ? "" : stripNamingRulesTags(part).trim()))
    .filter((part) => part.length > 0);
  return parts.length === 0 ? null : parts.join("\n\n");
}
