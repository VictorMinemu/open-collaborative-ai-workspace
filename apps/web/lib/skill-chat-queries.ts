"use client";

import {
  CompactionUpdatedEvent,
  ConversationSkillsResponse,
  parseSkillFrontmatter,
  SkillDraftCardView,
  SkillFileContentView,
  SkillFileTreeView,
} from "@ocw/contracts";
import { queryOptions, useMutation, useQuery } from "@tanstack/react-query";
import type { SkillDraftDiffFile } from "@/components/chat/skill-draft-diff-dialog";
import { api, isApiError } from "./api";
import type { SlashSkillOption } from "./slash-commands";

/**
 * 07.27 (D-11, D-12, D-31, D-32; UI-SPEC § 7, § 11, U-21, U-23): what the chat surfaces read and ask about skills. The
 * server decides every act: which skills a conversation offers (`GET /conversations/:id/skills`, the audience rule),
 * whether `/compact` runs (`POST /conversations/:id/compact`, decided like a prompt) and every Save of a drafted skill
 * (the card decision route, in card-queries.ts). Nothing here widens what the server answered.
 *
 * Keys live under `["skills", …]` so the skills section's resync refreshes them; the conversation's list sits under
 * `["skills", "list"]`, which `skill.updated` stales (any skill change can change what a conversation offers).
 */

export const skillChatKeys = {
  conversation: (conversationId: string) => ["skills", "list", "conversation", conversationId] as const,
  draft: (draftId: string) => ["skills", "chat-draft", draftId] as const,
  draftDiff: (draftId: string, skillId: string, seq: number) =>
    ["skills", "chat-draft", draftId, "diff", skillId, seq] as const,
};

/** 4xx answers are the server's decision: never retried. */
function noRetryOn4xx(failureCount: number, err: unknown): boolean {
  if (isApiError(err) && err.status >= 400 && err.status < 500) return false;
  return failureCount < 1;
}

// ---------------------------------------------------------------- the conversation's skills (the `/` menu)

/** One read per conversation, cached a minute: the menu filters the cached list as the person types. */
export function conversationSkillsQuery(conversationId: string) {
  return queryOptions({
    queryKey: skillChatKeys.conversation(conversationId),
    queryFn: ({ signal }) =>
      api.get(`/api/v1/conversations/${conversationId}/skills`, {
        schema: ConversationSkillsResponse,
        signal,
      }),
    staleTime: 60_000,
    retry: noRetryOn4xx,
  });
}

/**
 * The skills this conversation offers, for the viewer and every reader (D-21). `enabled` turns true the first time the
 * person types a slash word, so a chat whose menu never opens asks nothing.
 */
export function useConversationSkills(conversationId: string | null, { enabled }: { enabled: boolean }) {
  return useQuery({
    ...conversationSkillsQuery(conversationId ?? ""),
    enabled: enabled && !!conversationId,
  });
}

/** The server's rows as the menu's options (the order and the filter are `slashCommands`'). */
export function toSlashSkills(res: ConversationSkillsResponse | undefined): SlashSkillOption[] {
  return (res?.skills ?? []).map((s) => ({
    name: s.name,
    title: s.title,
    description: s.description,
    scope: s.scope,
    required: s.required,
    lastUsedAt: s.lastUsedAt,
  }));
}

// ---------------------------------------------------------------- /compact (D-32, U-23)

/** `POST /conversations/:id/compact` answers 202 `{ compactionId }` (07.27-18): the event's id field, parsed as such. */
const CompactRequested = CompactionUpdatedEvent.pick({ compactionId: true });

/** How long the note waits for the divider or `compaction.updated` (the server expires a lost request at 10 minutes). */
export const COMPACT_PENDING_MS = 10 * 60_000;

export const COMPACT_FAILED = "Couldn't compact the context. Try again.";
const OFFLINE = "You're offline. Try again when you're back online.";

export function compactConversation(conversationId: string): Promise<{ compactionId: string }> {
  return api.post(`/api/v1/conversations/${conversationId}/compact`, { schema: CompactRequested });
}

/** The toast for a refused or failed `/compact`, from the server's code (UI-SPEC § 11.4 Errors). */
export function compactErrorText(err: unknown, agentName: string): string {
  if (isApiError(err) && err.isNetwork) return OFFLINE;
  if (isApiError(err, 403) && err.code === "compact_not_allowed") {
    return `Only people who can message ${agentName} here can do this.`;
  }
  return COMPACT_FAILED;
}

/** A mutation on the compact route; the caller shows the pending note and the error toast. */
export function useCompactConversation(conversationId: string) {
  return useMutation({ mutationFn: () => compactConversation(conversationId) });
}

/** The pending "Compacting the context…" note of one conversation (null = none). */
export interface CompactPending {
  conversationId: string;
  /** Known once the route answered. */
  compactionId: string | null;
  since: number;
}

export type CompactPendingEvent =
  | { type: "divider"; conversationId: string }
  | { type: "updated"; event: CompactionUpdatedEvent }
  | { type: "tick"; now: number };

/**
 * What clears the pending note (the three clears, orchestrator reconcile with 07.27-18/30): the `context_compacted`
 * divider arriving in the conversation; `compaction.updated` on the viewer's `user:` topic for this conversation
 * (`done` clears quietly, `busy` and `failed` clear with the error toast); and, with no server timer frame for the web,
 * 10 minutes on the client. Anything else keeps it.
 */
export function compactPendingNext(
  pending: CompactPending | null,
  ev: CompactPendingEvent,
): { pending: CompactPending | null; toast: string | null } {
  if (!pending) return { pending, toast: null };
  if (ev.type === "divider") {
    return ev.conversationId === pending.conversationId
      ? { pending: null, toast: null }
      : { pending, toast: null };
  }
  if (ev.type === "tick") {
    return ev.now - pending.since >= COMPACT_PENDING_MS
      ? { pending: null, toast: null }
      : { pending, toast: null };
  }
  const e = ev.event;
  if (e.conversationId !== pending.conversationId) return { pending, toast: null };
  if (pending.compactionId !== null && e.compactionId !== pending.compactionId)
    return { pending, toast: null };
  return { pending: null, toast: e.status === "done" ? null : COMPACT_FAILED };
}

// ---------------------------------------------------------------- a drafted skill (the card's Show changes)

/** `GET /skill-drafts/:draftId`: the draft as its asker sees it (07.27-25; 404 to anyone else). */
export function useSkillDraft(draftId: string | null, { enabled = true }: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: skillChatKeys.draft(draftId ?? ""),
    queryFn: ({ signal }) =>
      api.get(`/api/v1/skill-drafts/${draftId}`, { schema: SkillDraftCardView, signal }),
    enabled: enabled && !!draftId,
    staleTime: 60_000,
    retry: noRetryOn4xx,
  });
}

/** A file of the version an update starts from, as the diff needs it. */
export interface SkillBaseFile {
  path: string;
  kind: "text" | "binary";
  bytes: number;
  text?: string | undefined;
}

/** The text after a `SKILL.md`'s frontmatter, without the blank lines that open it. */
function skillMdBody(text: string): string {
  const parsed = parseSkillFrontmatter(text);
  return (parsed.ok ? parsed.body : text).replace(/^\n+/u, "");
}

/**
 * What a drafted update changes against its base version, for `SkillDraftDiffDialog`: the draft's files in its order
 * (`SKILL.md` compared by its body, the card shows the name and description), then the base's files the draft no
 * longer has (an update keeps only the draft's files). Unchanged files are left out.
 */
export function skillDraftDiffFiles(
  view: Pick<SkillDraftCardView, "body" | "files">,
  base: readonly SkillBaseFile[],
): SkillDraftDiffFile[] {
  const byPath = new Map(base.map((f) => [f.path, f]));
  const out: SkillDraftDiffFile[] = [];
  const seen = new Set<string>();
  for (const f of view.files) {
    seen.add(f.path);
    const after = f.path === "SKILL.md" ? view.body.replace(/^\n+/u, "") : (f.text ?? null);
    const was = byPath.get(f.path);
    if (was?.kind === "binary") {
      out.push({
        path: f.path,
        before: null,
        after,
        binary: true,
        bytesBefore: was.bytes,
        bytesAfter: f.bytes,
      });
      continue;
    }
    const before = was?.text === undefined ? null : f.path === "SKILL.md" ? skillMdBody(was.text) : was.text;
    if (before !== after) out.push({ path: f.path, before, after });
  }
  for (const f of base) {
    if (seen.has(f.path)) continue;
    out.push(
      f.kind === "binary"
        ? { path: f.path, before: null, after: null, binary: true, bytesBefore: f.bytes }
        : { path: f.path, before: f.text ?? "", after: null },
    );
  }
  return out;
}

/**
 * The update's changes, read only while the dialog is open: the draft (`useSkillDraft`, the asker's own view) and the
 * base version's files (`GET /skills/:id/versions/:seq/files` and each text file's first page; a maintainer reads them).
 */
export function useSkillDraftDiff(view: SkillDraftCardView | null, open: boolean) {
  const draftId = view?.draftId ?? null;
  const skillId = view?.skillId ?? null;
  const seq = view?.current?.seq ?? null;
  const enabled = open && view?.mode === "update" && !!skillId && seq !== null;
  const draft = useSkillDraft(draftId, { enabled });
  const base = useQuery({
    queryKey: skillChatKeys.draftDiff(draftId ?? "", skillId ?? "", seq ?? 0),
    queryFn: async ({ signal }): Promise<SkillBaseFile[]> => {
      const tree = await api.get(`/api/v1/skills/${skillId}/versions/${seq}/files`, {
        schema: SkillFileTreeView,
        signal,
      });
      return Promise.all(
        tree.files.map(async (f): Promise<SkillBaseFile> => {
          if (f.kind !== "text") return { path: f.path, kind: "binary", bytes: f.bytes };
          const path = f.path.split("/").map(encodeURIComponent).join("/");
          const file = await api.get(`/api/v1/skills/${skillId}/versions/${seq}/files/${path}`, {
            schema: SkillFileContentView,
            signal,
          });
          return { path: f.path, kind: "text", bytes: f.bytes, text: file.text ?? "" };
        }),
      );
    },
    enabled,
    staleTime: 60_000,
    retry: noRetryOn4xx,
  });
  const shown = draft.data ?? view;
  return {
    files: shown && base.data ? skillDraftDiffFiles(shown, base.data) : null,
    loading: draft.isLoading || base.isLoading,
    error: draft.isError || base.isError,
  };
}
