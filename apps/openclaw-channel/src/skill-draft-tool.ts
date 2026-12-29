import type {
  OpenClawAgentTool,
  OpenClawPluginApi,
  OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/channel-core";
import { ZodError } from "zod";
import {
  AgentChannelSkillChange,
  AgentChannelSkillDraft,
  type AgentChannelSkillDraftResponse,
  SKILL_CHANGE_LIMITS,
  SKILL_SENTENCES,
  type SkillRefusalCode,
  STORE_SKILL_LIMITS,
} from "./agent-channel-protocol.js";
import { type AgentChannelClient, AgentChannelHttpError } from "./api-client.js";
// tool-guard.ts never imports this module (it reads the name from turn-scoped-tools.ts), so this import is one-way.
import { type ActiveTurn, approvalLabel, type ToolGuard } from "./tool-guard.js";
import { SKILL_DRAFT_TOOL_NAME } from "./turn-scoped-tools.js";

/**
 * `ocw_skill_draft` (07.27 D-11, D-12, D-38): any bot drafts a skill for the turn's asker, posted by the API as a
 * platform `skill_draft` card only that person saves, edits or discards. Like `ocw_profile_propose` (profile-tool.ts)
 * it is a thin, credential-free caller of the Agent Channel API that never decides (principle 9):
 *   - it resolves the active OCW turn from the trusted tool context and refuses locally without one, or when the turn
 *     does not offer the tool,
 *   - one draft per turn: a second call of the same turn is refused here (`one_per_turn`) before any request; the slot
 *     is taken while the call runs and kept once a card was posted (or the API answered its own turn or daily limit),
 *   - it posts (`POST /agent-channel/v1/skills/draft`) only the trusted turn's event and the model's closed draft
 *     fields (skillId, name, title, description, body, files, changelog; ADR-0160: or name with changes or undo),
 *     checked here with the mirror's schema; any other key (the model's own eventId included) or an invalid draft is
 *     refused and nothing is sent,
 *   - the route decides everything else: the tool on the turn, the asker, the maintainer of an updated skill, the
 *     scanner (secrets block the card), 1 a turn and 10 a day, taint (allowed, the draft is flagged, D-12;
 *     tool-guard.ts `ROUTE_DECIDES_TAINT`) and the ids-only audit,
 *   - the model reads a fixed sentence: posted (pending or blocked), or the refusal's fixed sentence; never an error
 *     body. Logs carry ids and codes only: never the name, the description, a path or any text.
 */

export { SKILL_DRAFT_TOOL_NAME };

/** Plugin-local: what the model is told about `ocw_skill_draft`. */
export const SKILL_DRAFT_TOOL_DESCRIPTION =
  "Create, change or undo a change of a skill for the person you work for. For a skill they already use, give its name and changes, and everything else in it stays. If it belongs to someone else, Tandem changes their own copy. To go back to the version before, give its name and undo. For a new one, give a name, a description, the SKILL.md body and optional extra files. Without their permission they get a card to review. One skill per turn.";

export type SkillDraftToolContext = Pick<
  OpenClawPluginToolContext,
  "sessionKey" | "nativeChannelId" | "agentId"
>;

type Logger = { info?: (m: string) => void; warn?: (m: string) => void };
export type SkillDraftToolDeps = {
  guard: ToolGuard;
  client: () => AgentChannelClient | null;
  logger?: Logger;
};

export type SkillDraftToolResult = {
  content: Array<{ type: "text"; text: string }>;
  details: {
    ok: boolean;
    code?: string;
    draftId?: string;
    messageId?: string;
    state?: "pending" | "blocked";
    /** What the person should hear besides that it is done or waiting. */
    note?: string;
  };
};

const answer = (text: string, details: SkillDraftToolResult["details"]): SkillDraftToolResult => ({
  content: [{ type: "text", text }],
  details,
});
const refused = (text: string, code: string) => answer(text, { ok: false, code });

/** The fixed sentences of the outcomes the plugin decides itself, and of a blocked card. */
export const SKILL_DRAFT_TOOL_SENTENCES = {
  blocked: "Draft posted, but it can't be saved as it is: the card shows why.",
  no_turn: "There is no active conversation turn, so I can't use this tool now.",
  not_in_turn: "Drafting skills is not available on this turn.",
  unknown_turn: "This conversation turn is no longer active.",
  unreachable: "The workspace could not be reached, so the draft may not have been posted.",
  unreadable: "The workspace answered in a form I can't read, so I can't tell whether the draft was posted.",
  extra_keys:
    "That tool only takes skillId, name, title, description, body, files, changes, undo and changelog. The draft always goes to the person you work for.",
  copy: "That skill belongs to someone else, so this is the person's own copy with the change. It applies to them only, and the original stays as it was.",
  bad_draft: `The draft is not valid: name is a lowercase skill name, description 1 to ${STORE_SKILL_LIMITS.descriptionMax} characters, body the SKILL.md text up to 64 KB, at most ${STORE_SKILL_LIMITS.draftFiles} extra files with paths such as references/tone.md (never SKILL.md), changelog ${STORE_SKILL_LIMITS.changelogMin} to ${STORE_SKILL_LIMITS.changelogMax} characters. To change a skill they already use, give only its name, up to ${SKILL_CHANGE_LIMITS.edits} changes and a changelog.`,
  one_per_turn: SKILL_SENTENCES.skill_draft_turn_limit,
} as const;

/** What the model reads for a posted card waiting for the person (named by the trusted turn, never by the model). */
export function skillDraftPostedSentence(asker: string | undefined): string {
  return `Draft posted as a card for ${approvalLabel(asker, 80) ?? "the person you work for"}. Nothing is saved until they save it.`;
}

/** The only keys the tool takes (the turn's event is added by the tool). */
const KEYS: ReadonlySet<string> = new Set([
  "skillId",
  "name",
  "title",
  "description",
  "body",
  "files",
  "changes",
  "undo",
  "changelog",
]);

const asParams = (params: unknown): Record<string, unknown> | undefined =>
  params && typeof params === "object" && !Array.isArray(params)
    ? (params as Record<string, unknown>)
    : undefined;

/** The draft body, or why the params are invalid (checked locally with the mirror's schema; the API re-validates). */
export function skillDraftOf(
  t: { eventId: string },
  params: unknown,
): { body: AgentChannelSkillDraft | AgentChannelSkillChange } | { error: string; code: string } {
  const p = asParams(params);
  if (!p) return { error: SKILL_DRAFT_TOOL_SENTENCES.bad_draft, code: "bad_draft" };
  if (Object.keys(p).some((k) => !KEYS.has(k))) {
    return { error: SKILL_DRAFT_TOOL_SENTENCES.extra_keys, code: "extra_keys" };
  }
  const schema = "changes" in p || "undo" in p ? AgentChannelSkillChange : AgentChannelSkillDraft;
  const body = schema.safeParse({ ...p, eventId: t.eventId });
  if (!body.success) return { error: SKILL_DRAFT_TOOL_SENTENCES.bad_draft, code: "bad_draft" };
  return { body: body.data };
}

/**
 * The turns that drafted (or are drafting) a skill: one draft per turn. Keyed by the gate's turn object, so a new turn
 * (a new `beginTurn`) may draft again and an ended turn is collected.
 */
const drafted = new WeakSet<ActiveTurn>();

/**
 * OCW-008: the turn's draft call (its exact request and its answer). The same call again in the turn (a duplicated or
 * retried tool call, while the first runs or after it posted) answers what the first one answers, with one request;
 * it is never refused as a second draft. Cleared with the slot when a refusal frees it.
 */
const sent = new WeakMap<ActiveTurn, { key: string; result: Promise<SkillDraftToolResult> }>();

/** The API's refusals that keep the turn's slot taken: drafting again in this turn cannot succeed. */
const SLOT_KEEPING_REFUSALS: ReadonlySet<string> = new Set([
  "skill_draft_turn_limit",
  "skill_draft_daily_limit",
  // OCW-008: the turn may not draft at all (a Work Zone session's output was read, or the tool is not offered).
  "skill_draft_unavailable",
  "unknown_turn",
]);

const KNOWN_REFUSALS: ReadonlySet<string> = new Set(Object.keys(SKILL_SENTENCES));

/** A refusal: the contracts' sentence for its code; for a code from a newer API, the API's own one-line sentence. */
function renderRefusal(code: string | null, sentence: string): SkillDraftToolResult {
  const known = code && KNOWN_REFUSALS.has(code) ? SKILL_SENTENCES[code as SkillRefusalCode] : undefined;
  const text = known ?? approvalLabel(sentence, 300) ?? SKILL_DRAFT_TOOL_SENTENCES.not_in_turn;
  return refused(text, code ?? "refused");
}

/** What the model reads for an answer: the posted card (pending or blocked), or the refusal's fixed sentence. */
export function renderSkillDraft(
  r: AgentChannelSkillDraftResponse,
  asker: string | undefined,
): SkillDraftToolResult {
  if (!r.ok) return renderRefusal(r.code, r.sentence);
  const text = r.state === "blocked" ? SKILL_DRAFT_TOOL_SENTENCES.blocked : skillDraftPostedSentence(asker);
  const note = r.copy ? SKILL_DRAFT_TOOL_SENTENCES.copy : undefined;
  return answer(note ? `${text} ${note}` : text, {
    ok: true,
    draftId: r.draftId,
    messageId: r.messageId,
    state: r.state,
    ...(note ? { note } : {}),
  });
}

/** What a failed request tells the model: a refusal body, an ended turn, an answer it cannot read, or unreachable. */
function failureOf(error: unknown): { result: SkillDraftToolResult; log: string } {
  if (error instanceof ZodError) {
    return { result: refused(SKILL_DRAFT_TOOL_SENTENCES.unreadable, "unreadable"), log: "unreadable" };
  }
  if (error instanceof AgentChannelHttpError) {
    const log = `${error.status}${error.code ? ` ${error.code}` : ""}`;
    if (error.answer) return { result: renderRefusal(error.answer.code, error.answer.sentence), log };
    if (
      (error.status === 404 && error.code === "unknown_turn") ||
      (error.status === 403 && error.code === "no_trigger")
    ) {
      return { result: refused(SKILL_DRAFT_TOOL_SENTENCES.unknown_turn, "unknown_turn"), log };
    }
    return { result: refused(SKILL_DRAFT_TOOL_SENTENCES.unreachable, "unreachable"), log };
  }
  const kind = error instanceof Error ? error.name : "error";
  return {
    result: refused(SKILL_DRAFT_TOOL_SENTENCES.unreachable, "unreachable"),
    log: /^[A-Za-z]{1,40}$/u.test(kind) ? kind : "error",
  };
}

/** A skill path as a JSON-schema hint for the model: up to 4 folders and a file name (the mirror's `SkillPath` decides). */
const PATH_SEGMENT = "[A-Za-z0-9][A-Za-z0-9._-]{0,99}";
const PATH_PATTERN = `^${PATH_SEGMENT}(/${PATH_SEGMENT}){0,4}$`;

const PARAMETERS = {
  type: "object",
  additionalProperties: false,
  properties: {
    skillId: {
      type: "string",
      description:
        "To update a skill the person maintains, its id (from a skill you read or were shown). Leave out for a new skill.",
    },
    name: {
      type: "string",
      pattern: "^[a-z0-9][a-z0-9-]{0,63}$",
      description: "The skill's name: lowercase letters, digits and dashes, such as supplier-emails.",
    },
    title: {
      type: "string",
      minLength: 1,
      maxLength: STORE_SKILL_LIMITS.titleMax,
      description: "A short title people read. Leave out to use the name.",
    },
    description: {
      type: "string",
      minLength: 1,
      maxLength: STORE_SKILL_LIMITS.descriptionMax,
      description: "What the skill does and when to use it, in one or two sentences.",
    },
    body: {
      type: "string",
      description: "The SKILL.md instructions, in Markdown, without frontmatter.",
    },
    files: {
      type: "array",
      maxItems: STORE_SKILL_LIMITS.draftFiles,
      description: "Optional extra text files of the skill.",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          path: { type: "string", pattern: PATH_PATTERN, description: "Such as references/tone.md." },
          text: { type: "string", description: "The file's text." },
        },
        required: ["path", "text"],
      },
    },
    changes: {
      type: "array",
      minItems: 1,
      maxItems: SKILL_CHANGE_LIMITS.edits,
      description:
        "What to change in a skill the person already uses. Leave out description, body and files.",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          file: {
            type: "string",
            pattern: PATH_PATTERN,
            description: "The file to change. Leave out for SKILL.md.",
          },
          find: {
            type: "string",
            description:
              "The exact text to replace, copied from the skill. It must appear once. Leave out to add text at the end.",
          },
          text: { type: "string", description: "The new text. Empty removes what find matched." },
        },
        required: ["text"],
      },
    },
    undo: {
      type: "boolean",
      description: "true to go back to the version before the last change. Give only the name.",
    },
    changelog: {
      type: "string",
      minLength: STORE_SKILL_LIMITS.changelogMin,
      maxLength: STORE_SKILL_LIMITS.changelogMax,
      description:
        "For a change, one line on what changed, in the person's language. They read it on the receipt.",
    },
  },
  required: ["name"],
} as const;

/** The tool for one OpenClaw tool context (the registered factory; exported for the tests and the registration). */
export function createSkillDraftTool(
  deps: SkillDraftToolDeps,
  ctx: SkillDraftToolContext,
): OpenClawAgentTool {
  const name = SKILL_DRAFT_TOOL_NAME;
  return {
    name,
    label: "Draft a skill",
    description: SKILL_DRAFT_TOOL_DESCRIPTION,
    parameters: PARAMETERS as unknown as Record<string, unknown>,
    async execute(_toolCallId, params, signal) {
      const t = deps.guard.findTurn(ctx);
      if (!t) return refused(SKILL_DRAFT_TOOL_SENTENCES.no_turn, "no_turn");
      if (!t.turn.tools.includes(name)) return refused(SKILL_DRAFT_TOOL_SENTENCES.not_in_turn, "not_in_turn");
      const built = skillDraftOf(t, params);
      if ("error" in built) {
        if (drafted.has(t)) return refused(SKILL_DRAFT_TOOL_SENTENCES.one_per_turn, "one_per_turn");
        return refused(built.error, built.code);
      }
      const key = JSON.stringify(built.body);
      const same = sent.get(t);
      if (same?.key === key) return same.result;
      if (drafted.has(t)) return refused(SKILL_DRAFT_TOOL_SENTENCES.one_per_turn, "one_per_turn");
      const client = deps.client();
      if (!client) return refused(SKILL_DRAFT_TOOL_SENTENCES.unreachable, "unreachable");
      // Reserved before awaiting, so two concurrent calls of one turn can never both post; the same call shares it.
      let answer: (r: SkillDraftToolResult) => void = () => {};
      const result = new Promise<SkillDraftToolResult>((resolve) => {
        answer = resolve;
      });
      drafted.add(t);
      sent.set(t, { key, result });
      const free = () => {
        drafted.delete(t);
        sent.delete(t);
      };
      try {
        const r = await client.skillDraft(built.body, signal);
        if (r.ok) deps.logger?.info?.(`${name}: ${t.eventId} posted ${r.draftId} (${r.state})`);
        else {
          deps.logger?.warn?.(`${name}: ${t.eventId} refused (${approvalLabel(r.code, 64) ?? "refused"})`);
          if (!SLOT_KEEPING_REFUSALS.has(r.code)) free();
        }
        answer(renderSkillDraft(r, t.requesterName));
      } catch (error) {
        const failure = failureOf(error);
        deps.logger?.warn?.(`${name}: ${t.eventId} failed (${failure.log})`);
        if (!SLOT_KEEPING_REFUSALS.has(failure.result.details.code ?? "")) free();
        answer(failure.result);
      }
      return result;
    },
  };
}

/** 07.27 (D-11): registered for every bot (turn-scoped: each turn's offer decides, the API decides each call). */
export function registerSkillDraftTool(api: OpenClawPluginApi, deps: SkillDraftToolDeps): void {
  api.registerTool((ctx: SkillDraftToolContext) => createSkillDraftTool(deps, ctx), {
    name: SKILL_DRAFT_TOOL_NAME,
  });
}
