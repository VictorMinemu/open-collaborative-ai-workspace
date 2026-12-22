"use client";

import {
  ConnectChooseAnswer,
  ConnectDecisionAnswer,
  ConnectOptionsAnswer,
  ConnectSignInAnswer,
  isAgentCardRoute,
} from "@ocw/contracts";
import {
  keepPreviousData,
  type QueryClient,
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useEffect, useRef } from "react";
import { api } from "./api";
import { refreshCard } from "./card-queries";

/**
 * Phase 07.41 (D-03, D-05, R-03; UI-SPEC W2): the `connect` card's decision routes. Every route acts on one request by
 * its server-minted id and carries the hash the card's view gave its asker; the card itself carries the next state, read
 * again per viewer through `GET /cards/:id` (`refreshConnectCard`). The browser never sees a token or a key: a sign-in
 * answers the vendor's authorize address only, and the whole page goes there (no popup, Pitfall 3).
 */

export const connectRequestKeys = {
  all: ["connect"] as const,
  /** A multi-select's option search (plans 14 and 17). */
  options: (requestId: string, q: string) => ["connect", requestId, "options", q] as const,
};

/** The route of one decision on a request: `/api/v1/connect/:requestId/<action>`. */
export function connectRoute(
  requestId: string,
  action: "sign-in" | "choose" | "options" | "secret" | "confirm" | "cancel" | "undo" | "connect-again",
): string {
  return `/api/v1/connect/${encodeURIComponent(requestId)}/${action}`;
}

/** Reads the card again for this viewer after a decision, a refusal or a return from the vendor. */
export function refreshConnectCard(qc: QueryClient, messageId: string): Promise<void> {
  return refreshCard(qc, messageId);
}

/**
 * The authorize address the page may go to: absolute https only; http only when the page itself is http (a local
 * stack). Anything else (a relative path, `javascript:`, `data:`, a protocol-relative address) is never followed
 * (T-07.41-08-02).
 */
export function safeAuthorizeUrl(raw: string, pageProtocol: string): string | null {
  if (!/^https?:\/\//i.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol === "https:" || (url.protocol === "http:" && pageProtocol === "http:")) return raw;
  return null;
}

/** Raised when the server answered an address the page refuses to follow (shown as the insecure-install line). */
export class UnsafeAuthorizeUrlError extends Error {
  constructor() {
    super("unsafe_authorize_url");
    this.name = "UnsafeAuthorizeUrlError";
  }
}

// ---------------------------------------------------------------- return route across the vendor round trip

/** sessionStorage key for `{requestId, return}` kept across the vendor round trip. */
export const CONNECT_CARD_RETURN_KEY = "ocw:connect-card-return";

/** Stores the chat route to come back to; anything that is not an internal app route is never stored. */
export function rememberConnectCardReturn(requestId: string, route: string | null): void {
  try {
    if (route && isAgentCardRoute(route)) {
      sessionStorage.setItem(CONNECT_CARD_RETURN_KEY, JSON.stringify({ requestId, return: route }));
    } else {
      sessionStorage.removeItem(CONNECT_CARD_RETURN_KEY);
    }
  } catch {
    // Storage blocked (private mode): the server's own return route still applies.
  }
}

/** Reads and clears the stored return route for `requestId`; re-validated before it is ever used. */
export function takeConnectCardReturn(requestId: string): string | null {
  try {
    const raw = sessionStorage.getItem(CONNECT_CARD_RETURN_KEY);
    sessionStorage.removeItem(CONNECT_CARD_RETURN_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { requestId?: unknown; return?: unknown };
    if (parsed.requestId !== requestId || typeof parsed.return !== "string") return null;
    return isAgentCardRoute(parsed.return) ? parsed.return : null;
  } catch {
    return null;
  }
}

/**
 * Sends the whole page to the vendor's authorize address (no popup, Pitfall 3), after remembering the chat route. An
 * address the page refuses to follow (not absolute https, or http off an http page) throws `UnsafeAuthorizeUrlError`.
 */
function followAuthorizeUrl(requestId: string, raw: string): string {
  const target = safeAuthorizeUrl(raw, window.location.protocol);
  if (!target) throw new UnsafeAuthorizeUrlError();
  const { pathname, search, hash } = window.location;
  rememberConnectCardReturn(requestId, `${pathname}${search}${hash}`);
  window.location.assign(target);
  return target;
}

/**
 * The sign-in tap (R-03: the tap is the consent to exactly the audience the hash binds): `POST …/sign-in {actionHash}`,
 * then the whole page goes to the vendor. A refused tap (expired, replaced, no longer allowed) reads the card again so
 * it shows the server's state.
 */
export function useConnectSignIn(messageId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ requestId, actionHash }: { requestId: string; actionHash: string }) => {
      const answer = await api.post(connectRoute(requestId, "sign-in"), {
        body: { actionHash },
        schema: ConnectSignInAnswer,
      });
      return followAuthorizeUrl(requestId, answer.authorizeUrl);
    },
    onError: (err) => {
      if (!(err instanceof UnsafeAuthorizeUrlError)) void refreshConnectCard(qc, messageId);
    },
  });
}

/** 07.41 review ME-02: while a sign-in waits on the vendor, the card is read again this often. */
export const CONNECT_PENDING_REFRESH_MS = 60_000;

/**
 * 07.41 review ME-02: a sign-in abandoned at the vendor (the person closed its page, or came back with the browser's Back)
 * never gets a callback. While the card shows the sign-in pending it is read again every minute, so the server's view
 * turns it into "You didn't finish signing in" with Try again once the sign-in's wait lapsed; a page restored from the
 * browser's back-forward cache forgets the tap it made (`onRestore`) and reads the card again at once.
 */
export function useConnectPendingRefresh(messageId: string, pending: boolean, onRestore: () => void): void {
  const qc = useQueryClient();
  const restore = useRef(onRestore);
  restore.current = onRestore;
  useEffect(() => {
    if (!pending) return;
    const timer = window.setInterval(
      () => void refreshConnectCard(qc, messageId),
      CONNECT_PENDING_REFRESH_MS,
    );
    return () => window.clearInterval(timer);
  }, [qc, messageId, pending]);
  useEffect(() => {
    const onShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      restore.current();
      void refreshConnectCard(qc, messageId);
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, [qc, messageId]);
}

// ---------------------------------------------------------------- W1: choice (07.41-14)

/**
 * A choice: one chip tap, or a multi-select's commit (R-03: when sign-in is next, the commit is the sign-in itself, one
 * tap). `POST …/choose {actionHash, optionIds}` sends the card's own opaque ids only, never a label; the answer moves the
 * card on (`{next: "card"}`, read again) or is the vendor's authorize address (followed like the sign-in tap).
 */
export function useConnectChoose(messageId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({
      requestId,
      actionHash,
      optionIds,
    }: {
      requestId: string;
      actionHash: string;
      optionIds: readonly string[];
    }): Promise<"card" | "vendor"> => {
      const answer = await api.post(connectRoute(requestId, "choose"), {
        body: { actionHash, optionIds: [...optionIds] },
        schema: ConnectChooseAnswer,
      });
      if ("authorizeUrl" in answer) {
        followAuthorizeUrl(requestId, answer.authorizeUrl);
        return "vendor";
      }
      return "card";
    },
    onSuccess: (next) => {
      if (next === "card") void refreshConnectCard(qc, messageId);
    },
    onError: (err) => {
      if (!(err instanceof UnsafeAuthorizeUrlError)) void refreshConnectCard(qc, messageId);
    },
  });
}

/** A multi-select's search waits this long after the last keystroke (UI-SPEC W1). */
export const CONNECT_OPTIONS_DEBOUNCE_MS = 250;

/** `GET …/options?q=`: the server's matches for a query, as opaque ids with labels and details (at most 8, plus total). */
export function connectOptionsQuery(requestId: string, q: string) {
  const query = q.trim();
  return queryOptions({
    queryKey: connectRequestKeys.options(requestId, query),
    queryFn: ({ signal }) =>
      api.get(`${connectRoute(requestId, "options")}?q=${encodeURIComponent(query)}`, {
        schema: ConnectOptionsAnswer,
        signal,
      }),
    staleTime: 30_000,
  });
}

/**
 * The multi-select's search for the debounced query `q`: enabled only for a searchable multi-select view and a
 * non-empty query (the view itself carries the first page). The previous answer stays while the next one loads.
 */
export function useConnectOptions(requestId: string, q: string, { enabled }: { enabled: boolean }) {
  return useQuery({
    ...connectOptionsQuery(requestId, q),
    enabled: enabled && q.trim() !== "",
    placeholderData: keepPreviousData,
  });
}

// ---------------------------------------------------------------- W3: the sealed secret (07.41-14, Pitfall 5)

/**
 * The sealed field's submit: `POST …/secret {actionHash, value}`, once. The key never becomes a mutation variable: the
 * caller hands it to `submit`, a one-shot slot holds it for the few microtasks until `mutationFn` takes it, and only the
 * request body carries it. No `mutationKey`, `gcTime: 0`, so a settled mutation is dropped at once; the variables are
 * the request id and hash only. Success or refusal, the card is read again (the server's view says checking, failed or
 * the receipt). The key is never in a toast, a log or an error the card shows.
 */
export function useConnectSecretSubmit(messageId: string) {
  const qc = useQueryClient();
  const slot = useRef<string | null>(null);
  const mutation = useMutation({
    gcTime: 0,
    mutationFn: async ({ requestId, actionHash }: { requestId: string; actionHash: string }) => {
      const value = slot.current;
      slot.current = null;
      if (!value) throw new Error("empty_secret");
      return api.post(connectRoute(requestId, "secret"), {
        body: { actionHash, value },
        schema: ConnectDecisionAnswer,
      });
    },
    onSettled: () => void refreshConnectCard(qc, messageId),
  });
  const { mutate } = mutation;
  const submit = useCallback(
    (value: string, target: { requestId: string; actionHash: string }) => {
      if (!value) return;
      slot.current = value;
      mutate(target);
    },
    [mutate],
  );
  return {
    submit,
    isPending: mutation.isPending,
    isSuccess: mutation.isSuccess,
    error: mutation.error,
  };
}

// ---------------------------------------------------------------- W4 and W5: confirm, cancel, undo, connect again (07.41-17)

/**
 * The confirmation's two buttons and the receipt's two links (R-03, R-04): `POST …/confirm {actionHash}`,
 * `…/cancel {actionHash}`, `…/undo {undoHash}` and `…/connect-again {actionHash}`. Each is one audited, hash-bound call;
 * the answer is only `{ok: true}`, so the card is read again once it settles (success or refusal) and the server's view
 * says what happened. Nothing is optimistic and nothing navigates: Connect again turns the same card into the sign-in.
 */
export function useConnectDecision(messageId: string, requestId: string) {
  const qc = useQueryClient();
  const settled = () => void refreshConnectCard(qc, messageId);
  const post = (action: "confirm" | "cancel" | "undo" | "connect-again", body: Record<string, string>) =>
    api.post(connectRoute(requestId, action), { body, schema: ConnectDecisionAnswer });
  const confirm = useMutation({
    mutationFn: ({ actionHash }: { actionHash: string }) => post("confirm", { actionHash }),
    onSettled: settled,
  });
  const cancel = useMutation({
    mutationFn: ({ actionHash }: { actionHash: string }) => post("cancel", { actionHash }),
    onSettled: settled,
  });
  const undo = useMutation({
    mutationFn: ({ undoHash }: { undoHash: string }) => post("undo", { undoHash }),
    onSettled: settled,
  });
  const connectAgain = useMutation({
    mutationFn: ({ actionHash }: { actionHash: string }) => post("connect-again", { actionHash }),
    onSettled: settled,
  });
  return { confirm, cancel, undo, connectAgain };
}
