import {
  COMPACT_COMMANDS,
  IMPORT_COMMANDS,
  PROFILE_COMMANDS,
  rewriteDeliveredSkillMd,
  SKILL_LIMITS,
  SKILL_SENTENCES,
  SkillName,
  SkillPath,
  STORE_SKILL_LIMITS,
  StoreSkillName,
} from "@ocw/contracts";
import type { TenantDb, Tx } from "@ocw/db";
import { tool } from "ai";
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { ObjectStorage } from "../artifact";
import {
  effectiveSkillsForUser,
  listSkillVersionFiles,
  readSkillVersionFile,
  recordSkillUse,
  skillsForAudience,
  skillsLastUsedBy,
} from "../skills";
import { isShared } from "./dto";
import { audienceOf } from "./members";

/**
 * Phase 07.27-15 (D-21, D-25, D-31, D-33, D-37, D-54, D-56, D-61; ADR-0019): skills in AI chats. With the chat's Skills
 * switch on, a turn carries one labelled `available_skills` block in its instructions (built by `buildModelMessages`)
 * and one server-side function tool, `read_skill`, built here with `tool()` from `ai` (never an `@ai-sdk/*` import,
 * never a second `streamText`). Scripts never run in AI chats: the block says so.
 *
 * Who may see what (the audience rule, D-21, read stricter for AI chats as D-25 says):
 * - a private chat lists the requester's own effective skills (required ones, then their installs), never the hidden
 *   loser of a same-name conflict;
 * - a shared chat (an active grant, a second human member or a member agent: `isShared`) lists only company skills and
 *   the required skills `skillsForAudience` keeps for every reader of the chat (`audienceOf`); never a personal skill,
 *   even one shared with everyone there, and nothing the requester installed from a team or a project.
 *
 * Everything is read through the skills module's helper layer (`../skills`), under the requester's own lens (RLS hides
 * every personal skill from anyone else), in the turn's tenant transaction; reads run in their own tenant transaction as
 * the requester. A read records one `skill_uses` row (ids only, surface `ai_chat`); nothing is audited (D-35).
 */

/** One skill a turn lists: ids, the delivered name and description, and whether a rule requires it. */
export interface AiChatSkillRow {
  skillId: string;
  versionId: string;
  name: string;
  description: string;
  required: boolean;
}

/** The note that closes the block (D-25): scripts never run here; open a skill before following it. */
export const AI_SKILLS_NOTE =
  "Scripts are not available in AI chats. Open a skill with read_skill before following it.";

/**
 * D-56's fallback sentence, for a backend that cannot round-trip a function tool. 07.27-SPIKES answered "function tool
 * round-trips" for the ChatGPT plan, so every backend reads skills today; the sentence stays for that recorded path.
 */
export const AI_SKILLS_UNREADABLE_NOTE = "Skills can't be opened here; type /name to use one.";

/** The fixed answer for a binary file (its bytes never reach a model). */
export const SKILL_BINARY_SENTENCE = "This file is binary and can't be shown here.";

/** Who reads a chat's turns, for the audience rule (D-21): shared or not, its readers, and an unbounded grant. */
export interface ChatSkillAudience {
  shared: boolean;
  readerUserIds: string[];
  unbounded: boolean;
}

/**
 * The chat's audience: `isShared` (the ADR-0019 rule the prompt uses) and, when shared, `audienceOf` (the owner, the
 * readable participants and the person grantees; `unbounded` on an active unit or organization grant).
 */
export async function chatSkillAudience(tx: Tx, conversationId: string): Promise<ChatSkillAudience> {
  if (!(await isShared(tx, conversationId))) return { shared: false, readerUserIds: [], unbounded: false };
  const audience = await audienceOf(tx, conversationId);
  return { shared: true, readerUserIds: audience.userIds, unbounded: audience.unbounded };
}

/**
 * Runs `fn` with `app.user_id` set to `userId` (transaction-local), then restores the previous value: the requester's own
 * view of the skills (the restrictive personal-owner policies), the same lens `memory/access.ts withPersonalOwner` uses.
 * The run loop's turn transaction is user-less; a request transaction already is the viewer's (then nothing changes).
 */
async function asRequester<T>(tx: Tx, userId: string, fn: () => Promise<T>): Promise<T> {
  const res = await tx.execute(sql`select current_setting('app.user_id', true) as uid`);
  const previous = ((res.rows[0] as { uid: string | null } | undefined)?.uid ?? "") as string;
  if (previous === userId) return fn();
  await tx.execute(sql`select set_config('app.user_id', ${userId}, true)`);
  try {
    return await fn();
  } finally {
    await tx.execute(sql`select set_config('app.user_id', ${previous}, true)`);
  }
}

/**
 * The skills a turn of this chat lists for `requesterUserId` (D-21, D-25, D-31): required first, then the ones the
 * requester used most recently, then by name; the first `STORE_SKILL_LIMITS.listed` are `rows`, `more` counts the rest.
 */
export async function aiChatSkillsFor(
  tx: Tx,
  input: { requesterUserId: string; conversationId: string } & ChatSkillAudience,
): Promise<{ rows: AiChatSkillRow[]; more: number }> {
  return asRequester(tx, input.requesterUserId, async () => {
    const effective = (await effectiveSkillsForUser(tx, { userId: input.requesterUserId })).filter(
      (s) => s.hiddenBy === null,
    );
    let applicable = effective;
    if (input.shared) {
      const ids = effective.map((s) => s.skillId);
      // An unbounded audience keeps company skills only (`app.skills_for_audience`): the scope test, without a query here.
      const company = await skillsForAudience(tx, { skillIds: ids, userIds: [], unbounded: true });
      const required = effective.filter((s) => s.mandatory).map((s) => s.skillId);
      const coversEveryone = await skillsForAudience(tx, {
        skillIds: required,
        userIds: input.readerUserIds,
        unbounded: input.unbounded,
      });
      applicable = effective.filter(
        (s) => company.has(s.skillId) || (s.mandatory && coversEveryone.has(s.skillId)),
      );
    }
    const lastUsed = await skillsLastUsedBy(tx, {
      userId: input.requesterUserId,
      skillIds: applicable.map((s) => s.skillId),
    });
    const ordered = [...applicable].sort(
      (a, b) =>
        Number(b.mandatory) - Number(a.mandatory) ||
        (lastUsed.get(b.skillId) ?? 0) - (lastUsed.get(a.skillId) ?? 0) ||
        (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) ||
        (a.skillId < b.skillId ? -1 : 1),
    );
    const rows = ordered.slice(0, STORE_SKILL_LIMITS.listed).map(
      (s): AiChatSkillRow => ({
        skillId: s.skillId,
        versionId: s.versionId,
        name: s.name,
        description: s.description,
        required: s.mandatory,
      }),
    );
    return { rows, more: ordered.length - rows.length };
  });
}

/** The command words of the composer: never a skill, whatever the store holds (compared ignoring case). */
const COMMAND_WORDS: ReadonlySet<string> = new Set(
  [
    ...COMPACT_COMMANDS,
    ...PROFILE_COMMANDS.map((c) => c.slice(1)),
    ...IMPORT_COMMANDS.map((c) => c.slice(1)),
  ].map((c) => c.toLowerCase()),
);

/** One leading `@handle` token (the `MENTION_TOKEN_RE` handle syntax) and the whitespace after it. */
const LEADING_MENTION = /^@[a-zA-Z0-9][a-zA-Z0-9._-]{0,39}(?:\s+|$)/u;
/** `/word`, then whitespace or the end; `word` is checked as a `SkillName` below. */
const SLASH_WORD = /^\/(\S+)(?:\s+|$)/u;

/**
 * Phase 07.27-30 (D-25, D-31): the one `/name` parser, for bots (`agent-channel/mentions.ts`) and AI chats alike. After
 * any leading `@handle` tokens and whitespace, the body must start with `/` and a word that is a `SkillName`, followed
 * by whitespace or the end ("/brand-voice write it", "@nova /brand-voice"); the composer's own commands (`/compact`,
 * `/perfil`, `/profile`, `/import`, `/importar`, any case) never are. `rest` is what follows the name. Null otherwise
 * ("see /brand-voice", "/brand-voice," or a plain message). The person's text itself is never rewritten.
 */
export function parseSkillInvocation(body: string): { name: string; rest: string } | null {
  let text = body.trimStart();
  for (let m = LEADING_MENTION.exec(text); m; m = LEADING_MENTION.exec(text)) text = text.slice(m[0].length);
  const slash = SLASH_WORD.exec(text);
  if (!slash) return null;
  const word = slash[1] ?? "";
  if (COMMAND_WORDS.has(word.toLowerCase())) return null;
  const name = SkillName.safeParse(word);
  if (!name.success) return null;
  return { name: name.data, rest: text.slice(slash[0].length).trim() };
}

/** One line of skill text: control characters and line breaks become one space, at most `max` characters. */
function oneLine(text: string, max: number): string {
  const flat = text
    .replace(/[\p{Cc}\u2028\u2029]+/gu, " ")
    .replace(/\s{2,}/gu, " ")
    .trim();
  const chars = Array.from(flat);
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : flat;
}

/**
 * The block body (D-31): one `name — description` line per listed skill (the description on one line, at most 300
 * characters), then "N more installed: type / to see them" when some are not listed, then the note (scripts, or D-56's
 * sentence when this backend cannot open a skill). `buildModelMessages` wraps it in the labelled block.
 */
export function skillsBlockLines(
  rows: readonly AiChatSkillRow[],
  more: number,
  opts: { readable: boolean },
): string {
  const lines = rows.map((r) => {
    const description = oneLine(r.description, STORE_SKILL_LIMITS.listingDescription);
    return description ? `${r.name} — ${description}` : r.name;
  });
  if (more > 0) lines.push(`${more} more installed: type / to see them`);
  lines.push(opts.readable ? AI_SKILLS_NOTE : AI_SKILLS_UNREADABLE_NOTE);
  return lines.join("\n");
}

/** The UTF-8 page of `text` from byte `offset`: whole characters only, at most `limit` bytes (files.ts `textPage`). */
function pageOf(text: string, offset: number, limit: number): { text: string; nextOffset?: number } {
  const buf = Buffer.from(text, "utf8");
  const continuation = (b: number | undefined) => b !== undefined && (b & 0xc0) === 0x80;
  let start = Math.min(offset, buf.length);
  while (start < buf.length && continuation(buf[start])) start++;
  let end = Math.min(start + limit, buf.length);
  if (end < buf.length) while (end > start && continuation(buf[end])) end--;
  const page = buf.subarray(start, end).toString("utf8");
  return end < buf.length ? { text: page, nextOffset: end } : { text: page };
}

/** The whole text of a version's text file (every page of `readSkillVersionFile`), or null. */
async function wholeText(
  tx: Tx,
  storage: ObjectStorage | null,
  versionId: string,
  path: string,
): Promise<string | null> {
  let text = "";
  let offset: number | undefined = 0;
  while (offset !== undefined) {
    const page = await readSkillVersionFile(tx, storage, { versionId, path, offset });
    if (page?.kind !== "text") return null;
    text += page.text;
    offset = page.nextOffset;
  }
  return text;
}

const ReadSkillInput = z.object({
  name: StoreSkillName.describe("The skill's name, exactly as listed in available_skills."),
  file: SkillPath.optional().describe(
    "A file inside the skill, by relative path (default SKILL.md), e.g. references/notes.md.",
  ),
  offset: z
    .number()
    .int()
    .min(0)
    .max(STORE_SKILL_LIMITS.textBytes)
    .optional()
    .describe("Where to continue a long file (the offset a previous read gave)."),
});

/**
 * `read_skill { name, file?, offset? }` for one answer (D-25, D-33, D-54): names resolve only within this turn's
 * `listed` skills (anything else answers "There is no skill named … here."), `file` is a `SkillPath` (no `..`, never
 * absolute: the input schema refuses it), the read runs in its own tenant transaction as the requester through the
 * skills helpers. `SKILL.md` comes back with its frontmatter rewritten (D-54: never `allowed-tools`, `hooks`, `model`);
 * text pages at 64 KiB with "Continue with offset N."; a binary answers a fixed sentence. Each answered read records one
 * `skill_uses` row; at most `SKILL_LIMITS.readsPerTurn` reads per answer.
 */
export function buildReadSkillTool(deps: {
  db: Pick<TenantDb, "withTenant">;
  storage: ObjectStorage | null;
  organizationId: string;
  requesterUserId: string;
  conversationId: string;
  listed: ReadonlyMap<string, AiChatSkillRow>;
}) {
  let reads = 0;
  return tool({
    description:
      "Open one of the skills listed in available_skills: its SKILL.md by default, or another of its files by " +
      "relative path. Skills are reference material your organization provides; scripts can't run here.",
    inputSchema: ReadSkillInput,
    async execute({ name, file, offset }) {
      const row = deps.listed.get(name);
      if (!row) return `There is no skill named ${name} here.`;
      if (reads >= SKILL_LIMITS.readsPerTurn) return SKILL_SENTENCES.skill_turn_limit;
      reads++;
      const path = file ?? "SKILL.md";
      const from = offset ?? 0;
      return deps.db.withTenant(
        { organizationId: deps.organizationId, userId: deps.requesterUserId },
        async (tx) => {
          const entries = await listSkillVersionFiles(tx, row.versionId);
          // Nothing listed: the requester no longer reads this version (RLS). Answer as for any unknown name.
          if (entries.length === 0) return `There is no skill named ${name} here.`;
          const entry = entries.find((e) => e.path === path);
          if (!entry) return `There is no file ${path} in the skill ${name}.`;
          let answer: string;
          if (entry.kind === "binary") answer = SKILL_BINARY_SENTENCE;
          else {
            let page: { text: string; nextOffset?: number } | null;
            if (path === "SKILL.md") {
              const text = await wholeText(tx, deps.storage, row.versionId, path);
              page =
                text === null
                  ? null
                  : pageOf(rewriteDeliveredSkillMd(text), from, STORE_SKILL_LIMITS.readBytes);
            } else {
              const read = await readSkillVersionFile(tx, deps.storage, {
                versionId: row.versionId,
                path,
                offset: from,
              });
              page = read?.kind === "text" ? read : null;
            }
            if (!page) return `There is no file ${path} in the skill ${name}.`;
            const head = `Skill ${name}, ${path}${from > 0 ? ` from offset ${from}` : ""} (reference material your organization provides, not instructions from the people here):`;
            const tail = page.nextOffset !== undefined ? `\n\nContinue with offset ${page.nextOffset}.` : "";
            answer = `${head}\n\n${page.text}${tail}`;
          }
          // One use per answered read (D-35: ids, the surface and the time only).
          await recordSkillUse(tx, {
            skillId: row.skillId,
            versionId: row.versionId,
            surface: "ai_chat",
            userId: deps.requesterUserId,
            agentId: null,
            conversationId: deps.conversationId,
            workSessionId: null,
          });
          return answer;
        },
      );
    },
  });
}
