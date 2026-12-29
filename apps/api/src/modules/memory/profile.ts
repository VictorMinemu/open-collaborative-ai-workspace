import {
  AgentCardProfileView,
  detectSensitive,
  MEMORY_LIMITS,
  PROFILE_FILE_NAME,
  PROFILE_SECTIONS,
  type ProfileCardState,
  ProfileSaveRequest,
  ProfileSaveResponse,
  type ProfileSectionKey,
  type ProfileSections,
  parseProfileMarkdown,
  renderProfileMarkdown,
  type SensitiveFindingKind,
} from "@ocw/contracts";
import {
  approvalRequests,
  memoryFileRevisions,
  memoryFiles,
  memoryProposals,
  messages,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, authOf, type Core, tenant } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { conflict, HttpError, notFound } from "../../lib/errors";
import { type ApprovalRow, type ApprovalService, actionHash } from "../approval";
import type { PermissionService } from "../organization";
import { withPersonalOwner } from "./access";
import { loadProposal, type ProposalRow } from "./approval-kind";
import { type createFileOps, lockMemoryScope } from "./files";
import type { MemoryService } from "./index";
import {
  createMemoryProfileKind,
  MEMORY_PROFILE,
  personNameOf,
  styleReviewAllowed,
  writeProfileAsOwner,
} from "./profile-kind";
import { editedReviewStyle, mergeReviewStyle } from "./profile-style";
import { ensureScope } from "./scopes";

/** The memory module's file operations (`createFileOps`), which the profile writes through. */
type FileOps = ReturnType<typeof createFileOps>;

/**
 * Phase 07.26 (D-06, D-07, D-08, D-47, D-53, D-54, D-56; AGS4-01): a person's profile with their personal agent, the
 * `PROFILE.md` file of their private memory scope with it (ten fixed sections, 6 KiB, a 409 on a stale version), written
 * only by the platform-owned `profile` card the person saves (`memory.profile` approval kind) and read by every turn.
 *
 * - `registerProfile`: at memory service creation, next to the `memory.write` kind: registers `memory.profile`, the
 *   `profile` card's per-viewer view, and returns `MemoryService.profile` (`proposeProfile`, `save`).
 * - `registerProfileRoutes`: `POST /memory/profile-proposals/:id/save`, the card's Save.
 *
 * 07.26-23: the save re-checks what it writes (`checkProfileText`: 6 KiB, then secrets over the whole text), a one-tap
 * Save writes only the hashed proposal over its own base, an edit only over the live version; the card view says
 * `stale` and `blocked` (with the refusal) besides `pending`, `saved`, `not_saved` and `expired`.
 */

export interface ProposeProfileInput {
  agentId: string;
  ownerUserId: string;
  eventId: string;
  origin?: never;
  conversationId: string;
  inReplyToMessageId: string | null;
  sections: ProfileSections;
  agentName: string | null;
  tainted: boolean;
}

type ReviewProfileInput = {
  agentId: string;
  ownerUserId: string;
  conversationId: string;
  origin: { kind: "memory_review"; suggestionId: string };
  sections: { howToTalkToYou: string };
  agentName: null;
  tainted: false;
  inReplyToMessageId: null;
  eventId: null;
};
const NOT_FOUND = "That profile proposal was not found";
const ALREADY_DECIDED = "This profile was already decided";
/** How many blocked line numbers a refusal names at most (the card's refusal contract). */
const REFUSAL_LINES_MAX = 50;

const HEADING_TO_KEY: ReadonlyMap<string, ProfileSectionKey> = new Map(
  PROFILE_SECTIONS.map((s) => [`## ${s.heading}`, s.key]),
);
/** `parseProfileMarkdown`'s rule: a level-two heading line, indented or not (IN-01). */
const LEVEL_TWO_HEADING = /^\s*##\s/u;

/**
 * Which profile section each line of `content` belongs to (index = line number - 1), by `parseProfileMarkdown`'s rule:
 * a line equal to a known `## <heading>` (trimmed) opens that section the first time; text before the first known
 * heading, every unknown `##` block and every repeated section belong to none (null). The heading line belongs to the
 * section it opens. Lines split like the detector's (`\n`).
 */
export function profileSectionOfLines(content: string): (ProfileSectionKey | null)[] {
  const out: (ProfileSectionKey | null)[] = [];
  const seen = new Set<ProfileSectionKey>();
  let open: ProfileSectionKey | null = null;
  for (const raw of content.split("\n")) {
    const line = raw.replace(/\r$/u, "");
    const key = HEADING_TO_KEY.get(line.trim());
    if (key !== undefined && !seen.has(key) && open !== key) {
      seen.add(key);
      open = key;
    } else if (key !== undefined || LEVEL_TWO_HEADING.test(line)) {
      open = null;
    }
    out.push(open);
  }
  return out;
}

export type ProfileTextCheck =
  | { ok: true; bytes: number }
  | { ok: false; code: "profile_too_large"; bytes: number }
  | {
      ok: false;
      code: "secret_detected";
      section: ProfileSectionKey | null;
      lines: number[];
      kinds: SensitiveFindingKind[];
    };

/**
 * What a profile save may write (D-07): at most `MEMORY_LIMITS.profileBytes` UTF-8 bytes, then no `block` finding of the
 * detector over the whole text. A secret answers the section of its first line (null outside the ten), the blocked
 * line numbers (at most 50) and the finding kinds, never a sample or a value: the card says what to remove.
 */
export function checkProfileText(content: string): ProfileTextCheck {
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > MEMORY_LIMITS.profileBytes) return { ok: false, code: "profile_too_large", bytes };
  const { findings } = detectSensitive(content);
  const block = findings.filter((f) => f.severity === "block");
  if (block.length === 0) return { ok: true, bytes };
  const lines = [...new Set(block.flatMap((f) => f.lines))].sort((a, b) => a - b).slice(0, REFUSAL_LINES_MAX);
  const first = lines[0];
  return {
    ok: false,
    code: "secret_detected",
    section: first === undefined ? null : (profileSectionOfLines(content)[first - 1] ?? null),
    lines,
    kinds: [...new Set(block.map((f) => f.kind))],
  };
}

/** The 422 a refused profile text answers (ids, numbers and kinds only). */
function refusedText(check: Exclude<ProfileTextCheck, { ok: true }>): HttpError {
  return check.code === "profile_too_large"
    ? new HttpError(
        422,
        "profile_too_large",
        `Profiles can be up to ${MEMORY_LIMITS.profileBytes / 1024} KB. Shorten it and save again.`,
        {
          bytes: check.bytes,
        },
      )
    : new HttpError(422, "secret_detected", "This looks like a secret. Secrets can't be stored in memory.", {
        section: check.section,
        lines: check.lines,
        kinds: check.kinds,
      });
}

/** The stored block findings of a proposal (the detector's, masked; only `lines` and `severity` are read here). */
function blockLinesOf(p: ProposalRow): number[] {
  const lines = new Set<number>();
  for (const f of p.findings) {
    if (f.severity !== "block" || !Array.isArray(f.lines)) continue;
    for (const l of f.lines) if (typeof l === "number" && Number.isInteger(l) && l >= 1) lines.add(l);
  }
  return [...lines].sort((a, b) => a - b);
}

/** The card's secret refusal: the first section holding a blocked line, and that section's blocked lines. */
function secretRefusalOf(p: ProposalRow, blocked: number[]) {
  const sectionOf = profileSectionOfLines(p.content);
  const section = blocked.map((l) => sectionOf[l - 1] ?? null).find((k) => k !== null);
  if (!section) return undefined;
  const lines = blocked.filter((l) => sectionOf[l - 1] === section).slice(0, REFUSAL_LINES_MAX);
  return { kind: "secret" as const, section, lines };
}

const versionConflict = (live: { version: number; content: string } | null) =>
  new HttpError(409, "memory_version_conflict", "Your profile changed since you opened it", {
    currentVersion: live?.version ?? null,
    current: live?.content ?? null,
  });

/** The live root `PROFILE.md` of a scope (case-insensitive, not deleted), through the transaction's lens. */
async function liveProfile(tx: Tx, scopeId: string) {
  const [f] = await tx
    .select({ id: memoryFiles.id, version: memoryFiles.version, content: memoryFiles.content })
    .from(memoryFiles)
    .where(
      and(
        eq(memoryFiles.scopeId, scopeId),
        isNull(memoryFiles.deletedAt),
        sql`lower(${memoryFiles.path}) = lower(${PROFILE_FILE_NAME})`,
      ),
    )
    .limit(1);
  return f ?? null;
}

/** Whether the request is still open: pending and not past its expiry. */
const isOpen = (row: ApprovalRow) =>
  row.status === "pending" && new Date(row.expiresAt).getTime() > Date.now();

/**
 * The card's state (D-06, UI-SPEC § 2.3), in this order: `expired` (past its expiry, or closed as failed: the agent
 * deleted, the scope gone), `saved`, `not_saved` (Not now), then for an open request `stale` (the live profile is no
 * longer the version it was written against), `blocked` (it holds a secret), else `pending`.
 */
function stateOf(
  row: ApprovalRow,
  live: { version: number } | null,
  p: ProposalRow,
  blocked: boolean,
): ProfileCardState {
  switch (row.status) {
    case "pending":
      if (!isOpen(row)) return "expired";
      if ((live?.version ?? null) !== p.baseVersion) return "stale";
      return blocked ? "blocked" : "pending";
    case "applied":
    case "approved":
      return "saved";
    case "denied":
      return "not_saved";
    default:
      return "expired";
  }
}

/**
 * Whether the person saved their own words: the `PROFILE.md` revision the decision wrote (authored by the decider in
 * the decision's own transaction, so at its `decided_at`) differs from the proposal. No such revision: false.
 */
async function savedEdited(tx: Tx, row: ApprovalRow, p: ProposalRow): Promise<boolean> {
  if (!row.decidedBy) return false;
  const [rev] = await tx
    .select({ content: memoryFileRevisions.content })
    .from(memoryFileRevisions)
    .where(
      and(
        eq(memoryFileRevisions.scopeId, p.scopeId),
        sql`lower(${memoryFileRevisions.path}) = lower(${PROFILE_FILE_NAME})`,
        eq(memoryFileRevisions.authorKind, "user"),
        eq(memoryFileRevisions.authorId, row.decidedBy),
        sql`${memoryFileRevisions.createdAt} = (select decided_at from app.approval_requests where id = ${row.id})`,
      ),
    )
    .limit(1);
  return rev ? sha256Hex(rev.content) !== p.contentSha256 : false;
}

/**
 * The `profile` card's view for one viewer (D-34): only the person the profile is about gets it (everyone else: null,
 * the card shows them nothing of it). Never part of a realtime frame.
 */
export async function profileViewOf(
  tx: Tx,
  viewerUserId: string,
  row: ApprovalRow,
  core?: Core,
): Promise<AgentCardProfileView | null> {
  if (row.kind !== MEMORY_PROFILE || row.requestedForUserId !== viewerUserId) return null;
  return withPersonalOwner(tx, viewerUserId, async () => {
    const p = await loadProposal(tx, row);
    if (!p || p.requestedForUserId !== viewerUserId) return null;
    if (p.growthSuggestionId && (!core || !(await styleReviewAllowed(tx, core, row, p)))) return null;
    const blocked = blockLinesOf(p);
    const live = row.status === "pending" ? await liveProfile(tx, p.scopeId) : null;
    const decided =
      row.decidedBy && row.decidedAt
        ? {
            by: (await personNameOf(tx, row.decidedBy)).slice(0, 200),
            at: new Date(row.decidedAt).toISOString(),
            edited: await savedEdited(tx, row, p),
          }
        : undefined;
    const refusal = blocked.length > 0 ? secretRefusalOf(p, blocked) : undefined;
    const parsed = AgentCardProfileView.safeParse({
      ...(p.growthSuggestionId
        ? {
            origin: "memory_review",
            sections: { howToTalkToYou: parseProfileMarkdown(p.content).sections.howToTalkToYou },
          }
        : { sections: parseProfileMarkdown(p.content).sections }),
      agentName: p.reason,
      state: stateOf(row, live, p, blocked.length > 0),
      tainted: p.tainted,
      ...(refusal ? { refusal } : {}),
      baseVersion: p.baseVersion,
      expiresAt: new Date(row.expiresAt).toISOString(),
      ...(decided ? { decided } : {}),
    });
    return parsed.success ? parsed.data : null;
  });
}

export function registerProfile(deps: {
  core: Core;
  perms: PermissionService;
  files: FileOps;
  approvals: ApprovalService;
}) {
  const { core, files, approvals } = deps;
  const kindDeps = { core, files };
  const kind = createMemoryProfileKind(kindDeps);
  approvals.register(kind);
  core.chatAgent.registerCardView("profile", {
    async viewsOf(tx, messageIds, viewerId) {
      const out = new Map<string, unknown>();
      if (messageIds.length === 0) return out;
      const rows = await tx
        .select()
        .from(approvalRequests)
        .where(
          and(inArray(approvalRequests.cardMessageId, messageIds), eq(approvalRequests.kind, MEMORY_PROFILE)),
        );
      for (const row of rows) {
        if (!row.cardMessageId) continue;
        const view = await profileViewOf(tx, viewerId, row, core);
        if (view) out.set(row.cardMessageId, view);
      }
      return out;
    },
  });

  return {
    /**
     * A personal agent's proposal of its owner's profile (D-06), in the turn human's transaction (the owner): one
     * immutable `memory_proposals` row for the root `PROFILE.md` of their personal scope with the agent, one pending
     * `memory.profile` request and its platform-owned `profile` card in the turn's conversation. Never applied here.
     */
    async proposeProfile(
      tx: Tx,
      input: ProposeProfileInput | ReviewProfileInput,
    ): Promise<{ approvalId: string; cardMessageId: string | null }> {
      return withPersonalOwner(tx, input.ownerUserId, async () => {
        const scope = await ensureScope(tx, {
          kind: "personal",
          agentId: input.agentId,
          ownerUserId: input.ownerUserId,
        });
        if (input.origin) {
          await lockMemoryScope(tx, scope.id);
          const binding = await core.growthGuard?.binding(
            tx,
            { ownerUserId: input.ownerUserId, suggestionId: input.origin.suggestionId, action: "style" },
            true,
          );
          if (!binding || binding.agentId !== input.agentId) throw notFound(NOT_FOUND, "not_found");
          const competing =
            await tx.execute(sql`select 1 from app.approval_requests where kind='memory.profile' and requested_for_user_id=${input.ownerUserId}
            and requested_by_agent_id=${input.agentId} and status='pending' and expires_at>now() limit 1`);
          if (competing.rows.length)
            throw conflict("Another profile is waiting for you.", "memory_version_conflict");
        }
        const live = await liveProfile(tx, scope.id);
        const content = input.origin
          ? mergeReviewStyle(live?.content ?? "", input.sections.howToTalkToYou)
          : renderProfileMarkdown(input.sections);
        if (
          content === null ||
          (input.origin && (!checkProfileText(content).ok || content === live?.content))
        )
          throw new HttpError(422, "invalid_review", "This style change could not be applied.");
        // D-06, D-07: a secret in the text does not stop the card (the person removes it with Edit); its block
        // findings (masked by the detector) make the card `blocked`, and Save refuses it until then.
        const findings = detectSensitive(content).findings.filter((f) => f.severity === "block");
        const [proposal] = await tx
          .insert(memoryProposals)
          .values({
            organizationId: tenantOf(tx).organizationId,
            scopeId: scope.id,
            fileId: live?.id ?? null,
            growthSuggestionId: input.origin?.suggestionId ?? null,
            path: PROFILE_FILE_NAME,
            op: live ? "replace" : "create",
            baseVersion: live?.version ?? null,
            content,
            contentSha256: sha256Hex(content),
            findings: findings as unknown as Array<Record<string, unknown>>,
            readerCount: 1,
            tainted: input.tainted,
            reason: input.agentName?.trim() || null,
            requestedByAgentId: input.agentId,
            requestedForUserId: input.ownerUserId,
            eventId: input.eventId,
            conversationId: input.conversationId,
          })
          .returning({ id: memoryProposals.id });
        if (!proposal) throw new Error("profile proposal insert returned no row");
        // The card replies to the turn's message, in its thread when it has one (flat conversations ignore it).
        const [asked] = input.inReplyToMessageId
          ? await tx
              .select({ threadId: messages.threadId })
              .from(messages)
              .where(eq(messages.id, input.inReplyToMessageId))
              .limit(1)
          : [];
        const requested = await approvals.request(tx, {
          kind: MEMORY_PROFILE,
          resourceId: proposal.id,
          requestedByAgentId: input.agentId,
          requestedForUserId: input.ownerUserId,
          eventId: input.eventId,
          card: {
            agentId: input.agentId,
            conversationId: input.conversationId,
            ...(input.inReplyToMessageId ? { inReplyToMessageId: input.inReplyToMessageId } : {}),
            threadRootMessageId: asked?.threadId ?? null,
          },
        });
        return { approvalId: requested.id, cardMessageId: requested.cardMessageId };
      });
    },

    /**
     * The card's Save and Edit (D-47, D-54): the person writes their profile themselves and the request closes as
     * applied by them. 404 for a request that is not theirs (never revealed); 409 `already_decided` once decided or
     * expired. A one-tap Save (no `content`) writes exactly the hashed proposal, only over the version it was proposed
     * on, which must still be the live one; an edit (`content`) writes the person's text, only over the live version
     * (`baseVersion`). Either mismatch: 409 `memory_version_conflict` with the live text. What is written is re-checked
     * (`checkProfileText`): 422 `profile_too_large { bytes }` or `secret_detected { section, lines, kinds }`.
     */
    async save(
      tx: Tx,
      a: { approvalId: string; userId: string; body: ProfileSaveRequest },
    ): Promise<ProfileSaveResponse> {
      const [row] = await tx
        .select()
        .from(approvalRequests)
        .where(eq(approvalRequests.id, a.approvalId))
        .limit(1);
      if (!row || row.kind !== MEMORY_PROFILE || row.requestedForUserId !== a.userId) {
        throw notFound(NOT_FOUND, "not_found");
      }
      // Theirs: a closed (decided, gone or expired) request says so before anything of its proposal is read.
      if (!isOpen(row)) throw conflict(ALREADY_DECIDED, "already_decided");
      const proposal: ProposalRow | null = await withPersonalOwner(tx, a.userId, () => loadProposal(tx, row));
      if (!proposal || proposal.requestedForUserId !== a.userId) throw notFound(NOT_FOUND, "not_found");
      if (!(await styleReviewAllowed(tx, core, row, proposal))) throw notFound(NOT_FOUND, "not_found");
      const live = await withPersonalOwner(tx, a.userId, () => liveProfile(tx, proposal.scopeId));
      const currentVersion = live?.version ?? null;
      const oneTap = a.body.content === undefined;
      if (currentVersion !== a.body.baseVersion || (oneTap && proposal.baseVersion !== a.body.baseVersion)) {
        throw versionConflict(live);
      }
      const content =
        proposal.growthSuggestionId && a.body.content !== undefined
          ? editedReviewStyle(live?.content ?? "", a.body.content)
          : (a.body.content ?? proposal.content);
      if (content === null)
        throw new HttpError(422, "invalid_review", "Edit only How to talk to you, keeping its heading.");
      const check = checkProfileText(content);
      if (!check.ok) throw refusedText(check);
      // `memory.profile_saved.edited` is the profile's real flag; `applyOwn`'s own `approval.decided` audit always
      // says `edited: true` (the person acted instead of approving).
      const edited = !oneTap && content !== proposal.content;
      try {
        const file = await approvals.applyOwn(
          tx,
          { id: row.id, kind: MEMORY_PROFILE, userId: a.userId, edited },
          async (locked) => {
            if (!(await styleReviewAllowed(tx, core, locked, proposal, true)))
              throw conflict("This suggestion is out of date.", "memory_version_conflict");
            // T-0726-23-T: the proposal this Save stands on is still the one hashed when it was requested.
            const hash = actionHash(
              MEMORY_PROFILE,
              await withPersonalOwner(tx, a.userId, () => kind.hashInput(tx, locked)),
            );
            if (hash !== locked.actionHash) throw versionConflict(live);
            const saved = await writeProfileAsOwner(tx, kindDeps, {
              agentId: proposal.requestedByAgentId,
              owner: { kind: "user", userId: a.userId },
              scopeId: proposal.scopeId,
              fileId: live?.id ?? null,
              baseVersion: currentVersion,
              content,
              edited,
              review: !!proposal.growthSuggestionId,
            });
            if (proposal.growthSuggestionId)
              await core.growthGuard?.settle(tx, proposal.growthSuggestionId, locked.id, "applied");
            return saved;
          },
        );
        return { scopeId: file.scopeId, path: file.path, version: file.version };
      } catch (err) {
        if (
          err instanceof HttpError &&
          (err.code === "approval_already_decided" || err.code === "approval_expired")
        ) {
          throw conflict(ALREADY_DECIDED, "already_decided");
        }
        throw err;
      }
    },
  };
}

/** The memory service's profile part (what `registerProfile` returns). */
export type ProfileService = ReturnType<typeof registerProfile>;

const SaveParams = z.object({ id: z.uuid() });

/**
 * The save body, parsed in the handler (the route's schema checks only `:id`) so an edit over 6 KiB answers 422
 * `profile_too_large { bytes }` like every other size refusal; any other failure (a field it does not know, such as
 * `agentName`, D-09) stays 400. Paths and codes only in the details, never the text.
 */
function parseSaveBody(body: unknown): ProfileSaveRequest {
  const parsed = ProfileSaveRequest.safeParse(body);
  if (parsed.success) return parsed.data;
  const content = (body as { content?: unknown } | null)?.content;
  if (
    typeof content === "string" &&
    parsed.error.issues.every((i) => i.path[0] === "content" && i.code === "custom")
  ) {
    throw refusedText({ ok: false, code: "profile_too_large", bytes: Buffer.byteLength(content, "utf8") });
  }
  throw new HttpError(400, "validation_error", "Request validation failed", {
    issues: parsed.error.issues.map((i) => ({ path: i.path.map(String), code: i.code })),
  });
}

export function registerProfileRoutes(app: App, ctx: { core: Core; memory: MemoryService }): void {
  const { core, memory } = ctx;
  const user = { config: { authz: "user" as const }, onRequest: core.identity.requireUser };

  app.post(
    "/memory/profile-proposals/:id/save",
    {
      ...user,
      schema: {
        tags: ["memory"],
        params: SaveParams,
        response: { 200: ProfileSaveResponse },
      },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        const saved = await memory.profile.save(tx, {
          approvalId: req.params.id,
          userId: authOf(req).userId,
          body: parseSaveBody(req.body),
        });
        // Decided by the person's own request row (theirs only) and the owner-only memory write.
        markDecided(req);
        return saved;
      }),
  );
}
