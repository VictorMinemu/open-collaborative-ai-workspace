import {
  type ComposableNoticeKind,
  EventTypes,
  NOTICE_KINDS,
  NOTICE_LIMITS,
  type NoticeCreatedEvent,
  type NoticeLink,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { Core } from "../core";

/**
 * Phase 07.24 (D-05, D-06, D-09, D-25, D-29; ADR-0060): the one writer of notices. Every producer (an agent's
 * `ocw_notice`, the automation runner, long tasks, reminders, account-pool alerts, the daily digest) writes its notice
 * here, in the same transaction as its fact, through ONE call of `app.insert_notice` (SECURITY DEFINER; the app role
 * inserts no notice directly). The function decides membership, the person's mutes, digest silence and the dedupe key;
 * when it writes nothing (muted kind, a notice with that key already there, not an active member) the writer answers
 * null and announces nothing. A written notice is announced on its owner's `user:` stream only (`notice.created`: id,
 * kind and silence; never the title or the body), published after commit by `appendEvent`.
 *
 * The writer reads no notice and takes only `realtime`, so modules that hold no full `Core` (account-pool alerts) can
 * build one. Titles come from `composeNoticeTitle` and bodies are plain text (never Markdown, never audited); both are
 * validated by the routes before they get here, so an out-of-range title or body is a programming error and throws.
 */

/** What a notice's source reference names, by stable id (`notices_source_ref_check`). */
export type NoticeSourceRefType =
  | "agent_turn"
  | "automation"
  | "automation_run"
  | "bot_task"
  | "pool_account"
  | "conversation";

export interface NoticeInput {
  /** The owner: the only person who will ever read it. */
  userId: string;
  /** `follow_up.due` is reserved (E7) and has no producer. */
  kind: ComposableNoticeKind;
  agentId?: string | null;
  sourceRef?: { type: NoticeSourceRefType; id: string } | null;
  /** From `composeNoticeTitle`: one line, 1-120 characters. */
  title: string;
  /** Plain text, ≤ 500: an agent's or a reminder's own words, or the daily summary's lines. */
  body?: string | null;
  link?: NoticeLink | null;
  /** Makes the producer idempotent per person (1-200 characters). */
  dedupeKey?: string | null;
}

export interface WrittenNotice {
  id: string;
  /** Arrived under the person's daily digest: no toast, no live badge bump (D-08). */
  silent: boolean;
}

export interface NoticeWriter {
  /** One notice for `input.userId` in the caller's tenant transaction; null when nothing was written. */
  write(tx: Tx, input: NoticeInput): Promise<WrittenNotice | null>;
}

interface LinkColumns {
  kind: NoticeLink["kind"] | null;
  conversationId: string | null;
  refId: string | null;
}

function linkColumns(link: NoticeLink | null | undefined, agentId: string | null): LinkColumns {
  if (!link) return { kind: null, conversationId: null, refId: null };
  switch (link.kind) {
    case "conversation":
      return { kind: link.kind, conversationId: link.conversationId, refId: null };
    case "message":
      return { kind: link.kind, conversationId: link.conversationId, refId: link.messageId };
    case "automation":
      return { kind: link.kind, conversationId: null, refId: link.automationId };
    case "scheduled":
      // The agent of a `scheduled` link is the notice's own agent (read back from `agent_id`), never a second column.
      if (link.agentId !== agentId) throw new Error("a scheduled notice link names the notice's own agent");
      return { kind: link.kind, conversationId: null, refId: link.automationId };
    case "account_pool":
      return { kind: link.kind, conversationId: null, refId: null };
    // 07.26 (D-28): a connector proposal or a registered MCP server, by id only (never a URL or host).
    case "connector_proposal":
      return { kind: link.kind, conversationId: null, refId: link.proposalId };
    case "connector":
      return { kind: link.kind, conversationId: null, refId: link.serverId };
    // 07.27 (D-46): a skill or a skill review, by id only (never a name, title or path); no conversation, a ref.
    case "skill":
      return { kind: link.kind, conversationId: null, refId: link.skillId };
    case "skill_review":
      return { kind: link.kind, conversationId: null, refId: link.reviewId };
  }
}

export function createNoticeWriter(deps: Pick<Core, "realtime">): NoticeWriter {
  return {
    async write(tx, input) {
      const title = input.title;
      if (title.length < 1 || title.length > NOTICE_LIMITS.titleMax)
        throw new Error("notice title out of range");
      const body = input.body ?? null;
      if (body !== null && (body.length < 1 || body.length > NOTICE_LIMITS.bodyMax)) {
        throw new Error("notice body out of range");
      }
      const agentId = input.agentId ?? null;
      const source = NOTICE_KINDS[input.kind].source;
      const link = linkColumns(input.link, agentId);
      const ref = input.sourceRef ?? null;
      const res = await tx.execute<{ id: string; silent: boolean }>(sql`
        select id, silent from app.insert_notice(
          ${input.userId}::uuid, ${input.kind}, ${source}, ${agentId}::uuid, ${ref?.type ?? null},
          ${ref?.id ?? null}::uuid, ${title}, ${body}, ${link.kind}, ${link.conversationId}::uuid,
          ${link.refId}::uuid, ${input.dedupeKey ?? null})`);
      const row = res.rows[0];
      if (!row) return null;
      const ev: NoticeCreatedEvent = { noticeId: row.id, kind: input.kind, silent: row.silent };
      await deps.realtime.appendEvent(tx, `user:${input.userId}`, EventTypes.noticeCreated, ev);
      return { id: row.id, silent: row.silent };
    },
  };
}
