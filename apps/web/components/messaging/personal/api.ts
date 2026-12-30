"use client";
import {
  type PersonalChatsPage as ChatsPage,
  MessagingQrFrame,
  PersonalChatsPage,
  PersonalCodeFrame,
  PersonalDisconnected,
  type PersonalLinkRequest,
  PersonalOrgSettings,
  PersonalPairChallenge,
  type PersonalScopeRequest,
  PersonalSendDetail,
  type PersonalSettingsPatch,
  PersonalWhatsAppStatus,
} from "@ocw/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { useAction, usePrivateQuery } from "@/components/messaging/private";
import { api, isApiError, type Schema } from "@/lib/api";

/**
 * Phase 34 (D-01, D-02, UI-SPEC "privacy"): every personal WhatsApp call the web makes, one typed hook each. Nothing
 * here goes through the shared TanStack cache: reads use `usePrivateQuery` (dropped on pagehide, refetched on focus) and
 * writes use `useAction` (aborted when the page hides). A mutation's variables are never kept: the pairing number lives
 * in the caller's state and in one request body, never in a key, a URL, storage or a log. Every successful write tells
 * the mounted `usePersonalStatus` readers to reload.
 */

const V1 = "/api/v1";
/** The member's own routes (the owner is the session; no route names a link or a user). */
export const PERSONAL_ROUTES = {
  status: "/me/whatsapp",
  link: "/me/whatsapp/link",
  pair: "/me/whatsapp/pair",
  pairCode: "/me/whatsapp/pair-code",
  qr: "/me/whatsapp/qr",
  code: "/me/whatsapp/code",
  cancel: "/me/whatsapp/pair/cancel",
  disconnect: "/me/whatsapp/disconnect",
  chats: "/me/whatsapp/chats",
  scope: "/me/whatsapp/scope",
  settings: "/me/whatsapp/settings",
  drafts: "/me/whatsapp/drafts",
  sends: "/me/whatsapp/sends",
  adminSettings: "/messaging/personal-settings",
} as const;
const url = (route: string) => `${V1}${route}`;
/** The base path `PairQr` polls (`{basePath}/qr`, `{basePath}/pair/cancel`). */
export const PERSONAL_BASE = url(PERSONAL_ROUTES.status);

// Every write reloads the mounted status readers (the "invalidate" of this module, with no shared cache to touch).
const statusListeners = new Set<() => void>();
export function invalidatePersonalStatus() {
  for (const listener of statusListeners) listener();
}

/** `GET /me/whatsapp`, private: polled every `interval` ms while a flow waits on the worker. */
export function usePersonalStatus(interval = 0) {
  const q = usePrivateQuery(url(PERSONAL_ROUTES.status), PersonalWhatsAppStatus, interval);
  const { reload } = q;
  useEffect(() => {
    statusListeners.add(reload);
    return () => {
      statusListeners.delete(reload);
    };
  }, [reload]);
  return q;
}

/** One fresh `GET /me/whatsapp` (a pairing starts at the link's current revision, never a stale poll's). */
export function readPersonalStatus(signal?: AbortSignal) {
  return api.get(url(PERSONAL_ROUTES.status), { schema: PersonalWhatsAppStatus, signal });
}

export type CallOutcome<R> = { ok: true; data: R } | { ok: false; error: unknown };

/**
 * One write: `run(variables)` sends once (a second press while busy is ignored) and resolves with the outcome. The
 * variables are passed straight into the request and dropped; nothing of them is stored by the hook.
 */
function useCall<V, R>(send: (variables: V, signal: AbortSignal) => Promise<R>, invalidate = true) {
  const action = useAction();
  const sendRef = useRef(send);
  sendRef.current = send;
  const { run: runAction, busy, issue, cancel } = action;
  const run = useCallback(
    async (variables: V): Promise<CallOutcome<R> | null> => {
      let outcome: CallOutcome<R> | null = null;
      await runAction(
        (signal) => sendRef.current(variables, signal),
        (data) => {
          outcome = { ok: true, data };
        },
        (error) => {
          outcome = { ok: false, error };
        },
      );
      if (outcome && (outcome as CallOutcome<R>).ok && invalidate) invalidatePersonalStatus();
      return outcome;
    },
    [runAction, invalidate],
  );
  return { run, busy, issue, cancel };
}

const post = <R>(route: string, schema: Schema<R>, body: unknown, signal: AbortSignal) =>
  api.post(url(route), { schema, body, signal });

/** `POST /me/whatsapp/link`: creates or reuses the member's one link, with the risk acknowledged. */
export const useLink = () =>
  useCall((body: PersonalLinkRequest, signal) =>
    post(PERSONAL_ROUTES.link, PersonalWhatsAppStatus, body, signal),
  );

/** `POST /me/whatsapp/pair`: starts a QR pairing at the link's revision. */
export const usePair = () =>
  useCall((v: { expectedRevision: number }, signal) =>
    post(PERSONAL_ROUTES.pair, PersonalPairChallenge, v, signal),
  );

/** `POST /me/whatsapp/pair-code`: the number goes in this body only, once (never a key, a URL or storage). */
export function requestPairCode(v: { expectedRevision: number; phone: string }, signal?: AbortSignal) {
  return api.post(url(PERSONAL_ROUTES.pairCode), {
    schema: PersonalPairChallenge,
    body: { expectedRevision: v.expectedRevision, phone: v.phone },
    signal,
  });
}
export const usePairCode = () => useCall(requestPairCode);

export type PersonalPair = { challengeId: string; epoch: number; expiresAt: string; revision: number };

/** `POST /me/whatsapp/code` once: the code for the session that started the pairing, or null while none arrived. */
export function readPairCode(pair: PersonalPair, signal?: AbortSignal) {
  return api.post(url(PERSONAL_ROUTES.code), {
    schema: PersonalCodeFrame.nullable(),
    body: { expectedRevision: pair.revision, challengeId: pair.challengeId, epoch: pair.epoch },
    signal,
  });
}

/**
 * Polls the pairing code for the starting session every `interval` ms until it arrives, then keeps it. The code is
 * shown on blur on purpose (UI-SPEC § 2.3, the W4 exception): the member switches to WhatsApp on the same phone. A
 * hidden page skips the read and the next visible moment reads at once.
 */
export function useCode(pair: PersonalPair | null, interval = 1000) {
  const [state, setState] = useState<{ key: string; frame: PersonalCodeFrame | null; failed: boolean }>();
  const key = pair ? `${pair.challengeId}:${pair.epoch}` : "";
  useEffect(() => {
    if (!pair) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined,
      done = false;
    const read = async () => {
      clearTimeout(timer);
      if (done || controller.signal.aborted) return;
      if (!document.hidden) {
        try {
          const frame = await readPairCode(pair, controller.signal);
          if (controller.signal.aborted) return;
          if (frame) {
            done = true;
            setState({ key, frame, failed: false });
            return;
          }
        } catch (e) {
          if (controller.signal.aborted) return;
          if (isApiError(e) && e.status !== 0) {
            done = true;
            setState({ key, frame: null, failed: true });
            return;
          }
        }
      }
      timer = setTimeout(read, interval);
    };
    void read();
    const visible = () => {
      if (!document.hidden) void read();
    };
    document.addEventListener("visibilitychange", visible);
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [key, pair, interval]);
  return state?.key === key ? { frame: state.frame, failed: state.failed } : { frame: null, failed: false };
}

/** `POST /me/whatsapp/qr`: one QR read (PairQr polls it through `PERSONAL_BASE`). */
export function readPairQr(pair: PersonalPair, after: number, signal?: AbortSignal) {
  return api.post(url(PERSONAL_ROUTES.qr), {
    schema: MessagingQrFrame.nullable(),
    body: { expectedRevision: pair.revision, challengeId: pair.challengeId, epoch: pair.epoch, after },
    signal,
  });
}

/** `POST /me/whatsapp/pair/cancel`. */
export const useCancelPair = () =>
  useCall((pair: PersonalPair, signal) =>
    post(
      PERSONAL_ROUTES.cancel,
      PersonalWhatsAppStatus,
      { expectedRevision: pair.revision, challengeId: pair.challengeId, epoch: pair.epoch, after: 0 },
      signal,
    ),
  );

/** `POST /me/whatsapp/disconnect`: always complete (D-02). */
export const useDisconnect = () =>
  useCall((v: { expectedRevision: number }, signal) =>
    post(PERSONAL_ROUTES.disconnect, PersonalDisconnected, v, signal),
  );

export type ChatsFilter = "all" | "groups" | "people" | "chosen";
export type ChatRow = ChatsPage["chats"][number];

/** The chats URL: only the search text, the filter and the server's cursor; never a number or a chat id. */
export function chatsUrl({ q, filter, cursor }: { q?: string; filter: ChatsFilter; cursor?: string | null }) {
  const params = new URLSearchParams();
  const text = q?.trim();
  if (text) params.set("q", text.slice(0, 100));
  params.set("filter", filter);
  if (cursor) params.set("cursor", cursor);
  return `${url(PERSONAL_ROUTES.chats)}?${params.toString()}`;
}

/** Reads every page of one query (the picker's "chosen" baseline, at most 10 pages of 50). */
export async function readAllChats(filter: ChatsFilter, signal?: AbortSignal, maxPages = 10) {
  const rows: ChatRow[] = [];
  let cursor: string | null = null,
    total = 0;
  for (let page = 0; page < maxPages; page++) {
    const next: ChatsPage = await api.get(chatsUrl({ filter, cursor }), {
      schema: PersonalChatsPage,
      signal,
    });
    rows.push(...next.chats);
    total = next.total;
    cursor = next.nextCursor;
    if (!cursor) break;
  }
  return { rows, total };
}

/**
 * `GET /me/whatsapp/chats?q=&filter=&cursor=`, 50 a page from the server. A new search or filter starts over;
 * `loadMore` appends the next page. Names stay in this component's memory and are dropped on pagehide.
 */
export function useChats({
  q,
  filter,
  enabled = true,
}: {
  q?: string;
  filter: ChatsFilter;
  enabled?: boolean;
}) {
  const [state, setState] = useState<{
    key: string;
    rows: ChatRow[];
    total: number;
    next: string | null;
    loading: boolean;
    failed: boolean;
  }>();
  const [generation, setGeneration] = useState(0);
  const key = JSON.stringify([q?.trim() ?? "", filter, generation]);
  const controller = useRef<AbortController | null>(null);
  const load = useCallback(
    async (cursor: string | null, append: boolean) => {
      controller.current?.abort();
      const own = new AbortController();
      controller.current = own;
      setState((s) =>
        append && s?.key === key
          ? { ...s, loading: true, failed: false }
          : { key, rows: [], total: 0, next: null, loading: true, failed: false },
      );
      try {
        const page = await api.get(chatsUrl({ q, filter, cursor }), {
          schema: PersonalChatsPage,
          signal: own.signal,
        });
        if (own.signal.aborted) return;
        setState((s) => ({
          key,
          rows: append && s?.key === key ? [...s.rows, ...page.chats] : page.chats,
          total: page.total,
          next: page.nextCursor,
          loading: false,
          failed: false,
        }));
      } catch {
        if (own.signal.aborted) return;
        setState((s) => ({
          key,
          rows: s?.key === key ? s.rows : [],
          total: s?.key === key ? s.total : 0,
          next: s?.key === key ? s.next : null,
          loading: false,
          failed: true,
        }));
      }
    },
    [key, q, filter],
  );
  useEffect(() => {
    if (!enabled) return;
    void load(null, false);
    const drop = () => {
      controller.current?.abort();
      setState(undefined);
    };
    window.addEventListener("pagehide", drop);
    return () => {
      window.removeEventListener("pagehide", drop);
      controller.current?.abort();
    };
  }, [enabled, load]);
  const current = state?.key === key ? state : undefined;
  return {
    rows: current?.rows ?? [],
    total: current?.total ?? 0,
    hasMore: !!current?.next,
    loading: enabled && (current?.loading ?? true),
    failed: current?.failed ?? false,
    loadMore: () => {
      if (current?.next && !current.loading) void load(current.next, true);
    },
    reload: () => setGeneration((g) => g + 1),
  };
}

/** What a scope dry run answers: how many removed chats hold stored messages (plan 15's route). */
export const ScopeDryRun: Schema<{ removedWithMessages: number }> = {
  parse(data) {
    const n = (data as { removedWithMessages?: unknown } | null)?.removedWithMessages;
    if (typeof data !== "object" || data === null || !Number.isSafeInteger(n) || (n as number) < 0)
      throw new TypeError("Unexpected scope dry run");
    return { removedWithMessages: n as number };
  },
};
/** A write whose answer the caller does not read (the status reload carries the new state). */
const Ignored: Schema<unknown> = { parse: (data) => data };

/** `PUT /me/whatsapp/scope`: `dryRun: true` only counts what a save would purge. */
export const useSaveScope = () =>
  useCall(
    (body: PersonalScopeRequest, signal) =>
      body.dryRun
        ? api.put(url(PERSONAL_ROUTES.scope), { schema: ScopeDryRun, body, signal })
        : api.put(url(PERSONAL_ROUTES.scope), { schema: Ignored, body, signal }).then(() => null),
    true,
  );

/** `PATCH /me/whatsapp/settings`: history, retention, "send after my approval" and "send when I ask in my chat". */
export const useSaveSettings = () =>
  useCall((body: PersonalSettingsPatch, signal) =>
    api.patch(url(PERSONAL_ROUTES.settings), { schema: Ignored, body, signal }),
  );

/** The same `PATCH /me/whatsapp/settings` once, outside the page (the send card's own action, ADR-0202). */
export async function savePersonalSettings(body: PersonalSettingsPatch): Promise<void> {
  await api.patch(url(PERSONAL_ROUTES.settings), { schema: Ignored, body });
  invalidatePersonalStatus();
}

/**
 * `GET /me/whatsapp/sends/:approvalId` (plan 16): the owner's live view of one send request (the card stores no name
 * or text). Private, never cached; `null` reads nothing.
 */
export function usePersonalSend(approvalId: string | null, interval = 0) {
  return usePrivateQuery(
    approvalId ? `${url(PERSONAL_ROUTES.sends)}/${encodeURIComponent(approvalId)}` : null,
    PersonalSendDetail,
    interval,
  );
}

/** `PATCH /me/whatsapp/drafts/:id` (plan 16): the edited text against the digest the member saw; the re-issued detail. */
export const useEditDraft = () =>
  useCall((v: { id: string; body: string; expectedDigest: string }, signal) =>
    api.patch(`${url(PERSONAL_ROUTES.drafts)}/${encodeURIComponent(v.id)}`, {
      schema: PersonalSendDetail,
      body: { body: v.body, expectedDigest: v.expectedDigest },
      signal,
    }),
  );

/** `GET /messaging/personal-settings` (admins with `messaging.manage`): the switch and a count only. */
export function usePersonalSettings(enabled = true) {
  return usePrivateQuery(enabled ? url(PERSONAL_ROUTES.adminSettings) : null, PersonalOrgSettings);
}

/** `PUT /messaging/personal-settings`. */
export const useSavePersonalSettings = () =>
  useCall((v: { expectedRevision: number; enabled: boolean }, signal) =>
    api.put(url(PERSONAL_ROUTES.adminSettings), { schema: PersonalOrgSettings, body: v, signal }),
  );

/**
 * Why a pairing call failed, in the flow's words (UI-SPEC § 2.4 plus the pairing-code limits of 34-07): the server's
 * closed codes first, then the status. `invalid` is the number check; `retryIn` is how long the retry stays disabled.
 */
export type PairIssue =
  | "invalid"
  | "cooldown"
  | "numbers"
  | "org"
  | "tooMany"
  | "codeUnavailable"
  | "unavailable"
  | "busy"
  | "alreadyLinked"
  | "off"
  | "failed";
export function pairIssue(err: unknown): PairIssue {
  if (!isApiError(err) || err.status === 0) return "failed";
  switch (err.code) {
    case "invalid_phone":
      return "invalid";
    case "pair_cooldown":
      return "cooldown";
    case "pair_numbers_limit":
      return "numbers";
    case "pair_org_limit":
      return "org";
    case "pairing_unavailable":
      return "codeUnavailable";
    case "whatsapp_unavailable":
      return "unavailable";
    case "writer_busy":
      return "busy";
    case "linked":
      return "alreadyLinked";
    case "not_enabled":
    case "not_allowed":
    case "not_member":
      return "off";
  }
  if (err.status === 429) return "tooMany";
  if (err.status === 503) return "unavailable";
  return "failed";
}
