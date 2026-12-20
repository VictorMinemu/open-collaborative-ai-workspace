import {
  AI_MAX_STEPS,
  type AiChatPolicy,
  type AiGenerationStatus,
  type AiReadSource,
  MessageInvokedSkill,
  type ModelCaps,
} from "@ocw/contracts";
import {
  agents,
  aiChatGrants,
  aiChats,
  aiGenerations,
  aiMessageContext,
  aiUserPreferences,
  conversationMembers,
  messages,
  orgMembers,
  type TenantDb,
  type Tx,
} from "@ocw/db";
import { type ModelMessage, type StopCondition, stepCountIs, type ToolSet } from "ai";
import { and, asc, desc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import type { ObjectStorage } from "../artifact";
import { aiAccessSql, isWorkCardNotice } from "../chat";
import { loadAiChatPolicy, type ResolvedModel } from "../model-gateway";
import { orgResource, type PermissionService } from "../organization";
import { scopedSources, type WebAccess, type WebSearchScope } from "../web-research";
import { attachmentPartsFor } from "./attachments";
import {
  type BuildInput,
  buildModelMessages,
  type PersistedTurn,
  type PromptParticipant,
} from "./build-model-messages";
import { chatTools, type GenerationRow } from "./dto";
import {
  type AiChatSkillRow,
  aiChatSkillsFor,
  buildReadSkillTool,
  chatSkillAudience,
  resolveAiInvocation,
  skillsBlockLines,
} from "./skills";
import { webUnavailableReason } from "./tools-state";
import { buildWebReadTool, buildWebSearchTool } from "./web-tools";

/**
 * The seam between persisted state and the model call: persisted rows (seq order, before the answer being
 * generated), chat settings, the requester's preferences, the viewer and the user messages' files →
 * `buildModelMessages`; nothing else assembles a prompt (P-05).
 *
 * Files (05-12): the bytes of each user message's attachments are read from the store here, for the resolved
 * model's caps (`attachmentPartsFor`), and travel as file/text parts of that message only. Without `files` (an
 * estimate for a turn that never reached a model) they count as zero-byte parts.
 *
 * Tools (05-11, D-04): when the chat has Web on and `webAllowed` holds for the requester and the resolved model
 * (policy, `ai_chat.web`, the model's search support), the plan backend gets its hosted `web_search` and organization
 * keys and the mock get the SearXNG function tool; never a provider-hosted search on an organization key. Tools come
 * with `stopWhen: stepCountIs(AI_MAX_STEPS)` and the prompt's web note; without them the turn has no tools at all.
 *
 * Skills (07.27-15, D-25, D-56, D-61): when the chat has Skills on and the requester's `skill.use` holds, the skills
 * that apply (`aiChatSkillsFor`: private = the requester's, shared = company skills and those required for everyone)
 * become one labelled `available_skills` block and the `read_skill` tool joins the turn's tools, on every backend
 * (07.27-SPIKES: a function tool round-trips on the ChatGPT plan). Skills off (or nothing applies) leaves the 07.26
 * prompt and tools exactly as they were.
 *
 * `/name` (07.27-30, D-25, D-31): with the skills on as above, the requester's last message of the turn that is a
 * `/name` invocation is decided by `resolveAiInvocation` (the same applicable set): used = one labelled `invoked_skill`
 * block after the skills block (the tools do not change: AI chats have no `ocw_*` tool); the outcome travels back as
 * `invokedSkill` for the run loop to store once on that message.
 */
export interface Turn {
  instructions: string;
  messages: ModelMessage[];
  tools: ToolSet | undefined;
  /** Set together with `tools`: at most `AI_MAX_STEPS` model steps per answer. */
  stopWhen: StopCondition<ToolSet> | undefined;
  truncated: boolean;
  /** 07.27-30: how the requester's `/name` went, for their message (`messages.invoked_skill`); absent otherwise. */
  invokedSkill?: { messageId: string; value: MessageInvokedSkill };
}

/** Where the turn reads attachment bytes and what the model can read (05-12). */
export interface TurnFiles {
  storage: ObjectStorage | null;
  caps: ModelCaps;
}

/** Estimates only: every attachment counts as a part, no byte is read. */
const ESTIMATE_FILES: TurnFiles = {
  storage: null,
  caps: { vision: true, pdf: true, webSearch: "none" },
};

/** What the turn needs to attach tools: the requester's resolved model and the resolver (absent = no tools). */
export interface TurnTools {
  resolved: ResolvedModel;
  perms: PermissionService;
  webResearch: WebAccess;
  webOff: boolean;
  onRead(sources: AiReadSource[]): void;
  onSearch(domains: string[]): void;
  /** Where `read_skill` reads skill files (07.27-15): its own tenant transaction as the requester, and the storage. */
  db: Pick<TenantDb, "withTenant">;
  storage: ObjectStorage | null;
}

/** The requester's message a `/name` may be in (07.27-30): its id and body, and whether its outcome is stored yet. */
type AskRow = { id: string; body: string; stored: boolean };

/**
 * The skills of this turn (07.27-15): `listing` is null when the chat's Skills switch is off, there is no model run (an
 * estimate), the requester may not use skills, or nothing applies; else the block body and the `read_skill` tool,
 * decided for the requester only (the asker pays and reads with their own rights, ADR-0019). `invocation` (07.27-30) is
 * the requester's `/name` in `ask` under the same conditions (null when `ask` is not one).
 */
async function skillsOfTurn(
  tx: Tx,
  generation: GenerationRow,
  on: boolean,
  t: TurnTools | undefined,
  ask: AskRow | null,
): Promise<{
  listing: { lines: string; tool: ToolSet } | null;
  invocation: Turn["invokedSkill"] | null;
  invoked: BuildInput["invoked"] | null;
}> {
  const none = { listing: null, invocation: null, invoked: null };
  if (!on || !t) return none;
  const requester = { kind: "user" as const, userId: generation.requesterUserId };
  if (!(await t.perms.decide(tx, requester, "skill.use", orgResource())).allowed) return none;
  const audience = await chatSkillAudience(tx, generation.conversationId);
  const { rows, more } = await aiChatSkillsFor(tx, {
    requesterUserId: generation.requesterUserId,
    conversationId: generation.conversationId,
    ...audience,
  });
  // A retried answer re-reads the skill for its prompt but never counts a second use (D-31: one invocation, one read).
  const resolved = ask
    ? await resolveAiInvocation(tx, {
        requesterUserId: generation.requesterUserId,
        conversationId: generation.conversationId,
        body: ask.body,
        record: !ask.stored,
        ...audience,
      })
    : null;
  const invocation =
    ask && resolved
      ? {
          messageId: ask.id,
          value: MessageInvokedSkill.parse(
            resolved.state === "used"
              ? { skillId: resolved.skillId, name: resolved.name, version: resolved.version, state: "used" }
              : { skillId: null, name: resolved.name, state: resolved.state },
          ),
        }
      : null;
  const invoked =
    resolved?.state === "used"
      ? { name: resolved.name, version: resolved.version, text: resolved.text }
      : null;
  if (rows.length === 0) return { listing: null, invocation, invoked };
  const listed = new Map<string, AiChatSkillRow>(rows.map((r) => [r.name, r]));
  return {
    listing: {
      lines: skillsBlockLines(rows, more, { readable: true }),
      tool: {
        read_skill: buildReadSkillTool({
          db: t.db,
          storage: t.storage,
          organizationId: generation.organizationId,
          requesterUserId: generation.requesterUserId,
          conversationId: generation.conversationId,
          listed,
        }),
      },
    },
    invocation,
    invoked,
  };
}

/**
 * The tools of this turn (null when Web is off, not allowed or not supported here) and, when the chat has Web on but
 * this requester and model may not use it, the reason (`webUnavailableReason`: policy → permission → model support).
 * Tools are decided for the requester only, never borrowed from the owner (D-06, T-06-05-02).
 */
async function webTools(
  tx: Tx,
  generation: GenerationRow,
  web: boolean,
  policy: AiChatPolicy,
  t: TurnTools | undefined,
): Promise<{ tools: ToolSet | null; withheldReason: string | null }> {
  if (!web || !t) return { tools: null, withheldReason: null };
  const { resolved, perms } = t;
  const reason = await webUnavailableReason(tx, {
    userId: generation.requesterUserId,
    policy,
    perms,
    caps: resolved.caps,
    backend: resolved.ref.backend,
    webOff: t.webOff,
  });
  if (reason !== null) return { tools: null, withheldReason: reason };
  const orgId = generation.organizationId;
  const tenant = { organizationId: orgId, userId: generation.requesterUserId };
  const scope: WebSearchScope = { kind: "generation", key: generation.id };
  // A later model step can run after a stop, a chat permission change or a Web toggle.
  // Recheck in a short transaction. Never hold a database connection during the network request.
  const checkAccess = async () => {
    const allowed = await t.db.withTenant(tenant, async (current) => {
      const [live] = await current
        .select({
          tools: aiChats.tools,
          access: aiAccessSql(tenant.userId, aiGenerations.conversationId),
        })
        .from(aiGenerations)
        .innerJoin(aiChats, eq(aiChats.conversationId, aiGenerations.conversationId))
        .where(
          and(
            eq(aiGenerations.id, generation.id),
            eq(aiGenerations.status, "running"),
            eq(aiGenerations.instanceId, generation.instanceId),
          ),
        )
        .limit(1);
      if (!live?.tools?.web || (live.access !== "owner" && live.access !== "chat")) return false;
      return (
        (await webUnavailableReason(current, {
          userId: tenant.userId,
          policy: await loadAiChatPolicy(current),
          perms,
          caps: resolved.caps,
          backend: resolved.ref.backend,
          webOff: t.webOff,
        })) === null
      );
    });
    if (!allowed) throw new Error("Web access unavailable");
  };
  const web_read = buildWebReadTool({
    async read(input) {
      await checkAccess();
      const { block, pages } = await t.webResearch.read({ ...input, orgId }, { scope, respectRobots: false });
      const sources = await t.db.withTenant(tenant, (current) =>
        scopedSources(
          current,
          scope,
          pages.map((page) => page.sourceId),
        ),
      );
      return {
        block,
        sources: pages.map((page, index): AiReadSource => {
          const { outcome, archivedAt } = page;
          return {
            href: sources[index]!.url,
            domain: page.host,
            outcome:
              outcome === "read" ||
              outcome === "archived" ||
              outcome === "blocked" ||
              outcome === "needs_browser"
                ? outcome
                : "failed",
            ...(archivedAt ? { archivedAt } : {}),
          };
        }),
      };
    },
    onRead: t.onRead,
  });
  const web_search =
    resolved.ref.backend === "chatgpt_plan"
      ? resolved.hostedTools.web_search
      : buildWebSearchTool({
          async search(input) {
            await checkAccess();
            return t.webResearch.search({ ...input, scope, orgId, interactive: true });
          },
          onSearch: t.onSearch,
        });
  return { tools: web_search ? { web_search, web_read } : null, withheldReason: null };
}

type Row = { id: string; authorKind: string; authorId: string | null };

type AgentInfo = { name: string; handle: string };

/**
 * P-05 and P-06 for one generation: `undefined` for a solo chat (no active grant, the owner is the only member, and
 * nobody else ever wrote: the Phase 5 prompt, byte for byte); otherwise the roster (requester-independent), whom this
 * turn answers and whether the chat is shared, plus every author's name (people) and name and handle (personas).
 */
async function participantsOf(
  tx: Tx,
  generation: GenerationRow,
  ownerUserId: string,
  rows: Row[],
): Promise<{
  participants: BuildInput["participants"];
  names: Map<string, string>;
  agentsById: Map<string, AgentInfo>;
}> {
  const conversationId = generation.conversationId;
  const [grant] = await tx
    .select({ id: aiChatGrants.id })
    .from(aiChatGrants)
    .where(and(eq(aiChatGrants.conversationId, conversationId), isNull(aiChatGrants.revokedAt)))
    .limit(1);
  const members = await tx
    .select({
      kind: conversationMembers.memberKind,
      id: conversationMembers.memberId,
      access: aiAccessSql(conversationMembers.memberId, conversationMembers.conversationId),
    })
    .from(conversationMembers)
    .where(eq(conversationMembers.conversationId, conversationId));
  const othersWrote = rows.some((r) => r.authorId !== null && r.authorId !== ownerUserId);
  // A transfer destination never becomes a personal chat, even if all grants have since been withdrawn.
  const transferred =
    (await tx.execute(sql`select app.transfer_untrusted(${conversationId}) as transferred`)).rows[0]
      ?.transferred === true;
  const multiplayer =
    transferred ||
    grant !== undefined ||
    members.some((m) => !(m.kind === "user" && m.id === ownerUserId)) ||
    othersWrote;
  const names = new Map<string, string>();
  const agentsById = new Map<string, AgentInfo>();
  if (!multiplayer) return { participants: undefined, names, agentsById };

  const humanIds = [
    ...new Set([
      ownerUserId,
      generation.requesterUserId,
      ...members.filter((m) => m.kind === "user").map((m) => m.id),
      ...rows.filter((r) => r.authorKind === "user" && r.authorId).map((r) => r.authorId as string),
    ]),
  ];
  const people = await tx
    .select({ id: orgMembers.userId, name: orgMembers.displayName, role: orgMembers.role })
    .from(orgMembers)
    .where(inArray(orgMembers.userId, humanIds));
  const byId = new Map(people.map((p) => [p.id, p]));
  for (const p of people) names.set(p.id, p.name);
  const memberAgentIds = members.filter((m) => m.kind === "agent").map((m) => m.id);
  // Persona authors (agent rows with an author id) are looked up even when they are no longer members.
  const agentIds = [
    ...new Set([
      ...memberAgentIds,
      ...rows.filter((r) => r.authorKind === "agent" && r.authorId).map((r) => r.authorId as string),
    ]),
  ];
  const directory = agentIds.length
    ? await tx
        .select({ id: agents.id, name: agents.name, handle: agents.username })
        .from(agents)
        .where(inArray(agents.id, agentIds))
    : [];
  for (const a of directory) agentsById.set(a.id, { name: a.name, handle: a.handle });
  const bots = directory.filter((a) => memberAgentIds.includes(a.id));

  const access = new Map(
    members.filter((m) => m.kind === "user").map((m) => [m.id, m.access as PromptParticipant["access"]]),
  );
  const human = (id: string): PromptParticipant => ({
    kind: "user",
    id,
    name: byId.get(id)?.name ?? "Former member",
    role: byId.get(id)?.role ?? null,
    access: id === ownerUserId ? "owner" : (access.get(id) ?? null),
  });
  // Owner first, then the other humans by name, then agents by handle: the same list whoever asks.
  // Only people who can read the chat now: a participation row outlives a lost unit membership (06-04), and someone
  // removed from the granted team must leave the roster at once (06-12). Their messages stay attributed.
  const others = members
    .filter((m) => m.kind === "user" && m.id !== ownerUserId && m.access !== null)
    .map((m) => human(m.id))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const roster: PromptParticipant[] = [
    human(ownerUserId),
    ...others,
    ...bots
      .map((b): PromptParticipant => ({ kind: "agent", id: b.id, name: b.name, handle: b.handle }))
      .sort((a, b) => (a.handle ?? "").localeCompare(b.handle ?? "")),
  ];

  // Whom this turn answers: the authors of the messages answered by any attempt of this answer (P-07); the
  // requester when nothing is recorded (an answer from before Phase 6).
  const answered = await tx
    .select({ authorId: messages.authorId })
    .from(aiMessageContext)
    .innerJoin(messages, eq(messages.id, aiMessageContext.messageId))
    .innerJoin(aiGenerations, eq(aiGenerations.id, aiMessageContext.answeredByGenerationId))
    .where(
      and(
        eq(aiGenerations.assistantMessageId, generation.assistantMessageId),
        eq(aiMessageContext.authorKind, "user"),
      ),
    )
    .orderBy(asc(messages.seq));
  const respondingIds = [
    ...new Set(answered.map((a) => a.authorId).filter((id): id is string => id !== null)),
  ];
  const respondingTo = (respondingIds.length ? respondingIds : [generation.requesterUserId]).map(human);

  const humanMembers = members.filter((m) => m.kind === "user").length;
  // D-06 (06-12): a persona reads the whole chat, so an agent member counts as sharing (no personal instructions).
  const shared = transferred || grant !== undefined || humanMembers > 1 || memberAgentIds.length > 0;
  return {
    participants: { roster, respondingTo, shared },
    names,
    agentsById,
  };
}

export async function loadTurn(
  tx: Tx,
  generation: GenerationRow,
  ctx: { orgName: string; now: Date; policy: AiChatPolicy; tools?: TurnTools; files?: TurnFiles },
): Promise<Turn> {
  const [assistant] = await tx
    .select({ seq: messages.seq })
    .from(messages)
    .where(eq(messages.id, generation.assistantMessageId))
    .limit(1);
  if (!assistant) throw new Error("assistant message missing");
  const history = await tx
    .select({
      id: messages.id,
      authorKind: messages.authorKind,
      authorId: messages.authorId,
      createdAt: messages.createdAt,
      transferred: sql<boolean>`app.transfer_untrusted(${messages.conversationId},${messages.id})`,
      body: messages.body,
      status: messages.status,
      deletedAt: messages.deletedAt,
      invokedSkill: messages.invokedSkill,
    })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, generation.conversationId),
        isNull(messages.threadId),
        lt(messages.seq, assistant.seq),
      ),
    )
    .orderBy(asc(messages.seq));

  // Multiplayer carries recent access notices in the model context. Work
  // notices belong only to history. Keep human messages with the same text.
  const rows = history.filter((row) => !isWorkCardNotice(row));
  const assistantIds = rows.filter((r) => r.authorKind === "agent").map((r) => r.id);
  const statuses = new Map<string, AiGenerationStatus>();
  if (assistantIds.length) {
    const gens = await tx
      .select({ messageId: aiGenerations.assistantMessageId, status: aiGenerations.status })
      .from(aiGenerations)
      .where(inArray(aiGenerations.assistantMessageId, assistantIds))
      .orderBy(desc(aiGenerations.attempt), desc(aiGenerations.startedAt));
    for (const g of gens) if (!statuses.has(g.messageId)) statuses.set(g.messageId, g.status);
  }
  const [chat] = await tx
    .select()
    .from(aiChats)
    .where(eq(aiChats.conversationId, generation.conversationId))
    .limit(1);
  if (!chat) throw new Error("ai chat missing");
  const { participants, names, agentsById } = await participantsOf(tx, generation, chat.ownerUserId, rows);

  // Rows by author (P-06, research pitfall 3): only the chat's own model (agent, no author id) answers as the
  // assistant; an agent with an id is a persona whose words are a user-side block; system rows are notices.
  const turns: PersistedTurn[] = rows.map((r): PersistedTurn => {
    const model = r.authorKind === "agent" && r.authorId === null;
    const base: PersistedTurn = {
      id: r.id,
      role: model ? "assistant" : "user",
      body: r.body,
      status: r.status,
      generationStatus: model ? (statuses.get(r.id) ?? null) : null,
      deleted: r.deletedAt !== null,
      ...(r.transferred ? { outsideContent: true } : {}),
    };
    if (r.authorKind === "system") return { ...base, kind: "notice" };
    // Read by the multiplayer format only (P-06): the solo prompt ignores author and time.
    if (!participants || !r.authorId) return base;
    const at = new Date(r.createdAt).toISOString();
    if (r.authorKind === "agent") {
      const a = agentsById.get(r.authorId);
      return {
        ...base,
        author: { kind: "agent", id: r.authorId, name: a?.name ?? "Former agent", handle: a?.handle ?? null },
        at,
      };
    }
    return {
      ...base,
      author: { kind: "user", id: r.authorId, name: names.get(r.authorId) ?? "Former member" },
      at,
    };
  });
  const [prefs] = await tx
    .select({ instructions: aiUserPreferences.instructions })
    .from(aiUserPreferences)
    .where(eq(aiUserPreferences.userId, generation.requesterUserId))
    .limit(1);
  const [viewer] = await tx
    .select({ displayName: orgMembers.displayName })
    .from(orgMembers)
    .where(eq(orgMembers.userId, generation.requesterUserId))
    .limit(1);
  const humans = await tx
    .select({ id: conversationMembers.memberId })
    .from(conversationMembers)
    .where(
      and(
        eq(conversationMembers.conversationId, generation.conversationId),
        eq(conversationMembers.memberKind, "user"),
      ),
    );

  const { tools: web, withheldReason } = await webTools(
    tx,
    generation,
    chat.tools?.web === true,
    ctx.policy,
    ctx.tools,
  );
  // 07.27-30: the requester's last live message of this turn, where a `/name` may be.
  const asked = rows
    .filter(
      (r) => r.authorKind === "user" && r.authorId === generation.requesterUserId && r.deletedAt === null,
    )
    .at(-1);
  const ask = asked ? { id: asked.id, body: asked.body, stored: asked.invokedSkill !== null } : null;
  const {
    listing: skills,
    invocation,
    invoked,
  } = await skillsOfTurn(tx, generation, chatTools(chat.tools).skills === true, ctx.tools, ask);
  // Without skills the web tools travel exactly as in 07.26; with both, one tool set.
  const tools = skills ? { ...(web ?? {}), ...skills.tool } : web;
  const files = ctx.files ?? ESTIMATE_FILES;
  const attachments = await attachmentPartsFor(
    tx,
    turns.filter((t) => t.role === "user" && t.kind !== "notice" && !t.deleted).map((t) => t.id),
    files.storage,
    files.caps,
  );
  const built = buildModelMessages({
    purpose: "chat",
    webSearch: web !== null,
    rows: turns,
    viewer: { displayName: viewer?.displayName ?? "a member", orgName: ctx.orgName, now: ctx.now },
    chat: {
      instructions: chat.instructions,
      usePersonalInstructions: chat.usePersonalInstructions,
      humanMembers: humans.length,
    },
    personalInstructions: prefs?.instructions ?? "",
    attachments,
    maxContextTokens: ctx.policy.maxContextTokens,
    // Only when this turn carries skills (07.27-15): its absence keeps the 07.26 prompt byte for byte.
    ...(skills ? { skills: { lines: skills.lines } } : {}),
    // Only when the requester invoked a skill the chat applies (07.27-30): absent keeps the prompt byte for byte.
    ...(invoked ? { invoked } : {}),
    // Only for a multiplayer chat (P-05): its absence keeps a solo prompt byte-identical to Phase 5. D-06: Web on for
    // the chat but not for this requester → no tools and a withheld line the model can explain.
    ...(participants
      ? {
          participants: withheldReason
            ? { ...participants, withheld: [{ tool: "web", reason: withheldReason }] }
            : participants,
        }
      : {}),
  });
  const outcome = invocation ? { invokedSkill: invocation } : {};
  return tools
    ? { ...built, tools, stopWhen: stepCountIs(AI_MAX_STEPS), ...outcome }
    : { ...built, tools: undefined, stopWhen: undefined, ...outcome };
}
