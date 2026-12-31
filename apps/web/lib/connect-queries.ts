"use client";

import { ConnectChooseAnswer, ConnectDecisionAnswer, ConnectOptionsAnswer } from "@ocw/contracts";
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
import { cardKeys, refreshCard } from "./card-queries";
import {
  cardSignIn,
  safeAuthorizeUrl,
  UnsafeAuthorizeUrlError,
  useCardSignInWaiting,
} from "./connect-installed-signin";

export { safeAuthorizeUrl, UnsafeAuthorizeUrlError } from "./connect-installed-signin";

/**
 * Phase 07.41 (D-03, D-05, R-03; UI-SPEC W2): the `connect` card's decision routes. Every route acts on one request by
 * its server-minted id and carries the hash the card's view gave its asker; the card itself carries the next state, read
 * again per viewer (`refreshConnectCard`). The browser never sees a token or a key: a sign-in
 * answers the vendor's authorize address only, and the whole page goes there (no popup, Pitfall 3).
 */

export const connectRequestKeys = {
  all: ["connect"] as const,
  /** A multi-select's option search (plans 14 and 17). */
  options: (requestId: string, q: string) => ["connect", requestId, "options", q] as const,
  /** 07.42-16: a Work Zone session's card as this viewer sees it (`GET /connect/:requestId`). Every viewer's copy. */
  view: (requestId: string) => ["connect", requestId, "view"] as const,
};

/** The route of one decision on a request: `/api/v1/connect/:requestId/<action>`. */
export function connectRoute(
  requestId: string,
  action: "sign-in" | "choose" | "options" | "secret" | "confirm" | "cancel" | "undo" | "connect-again",
): string {
  return `/api/v1/connect/${encodeURIComponent(requestId)}/${action}`;
}

/**
 * Where a connect card lives, which is what a decision on it reads again: a chat's card with its message
 * (`GET /cards/:id`), a Work Zone session's by its request (`GET /connect/:requestId`, 07.42-16).
 */
export type ConnectHost = { messageId: string } | { requestId: string };

/** Reads the card again for this viewer after a decision, a refusal or a return from the vendor. */
export async function refreshConnectCard(qc: QueryClient, host: ConnectHost): Promise<void> {
  if ("requestId" in host) return qc.invalidateQueries({ queryKey: connectRequestKeys.view(host.requestId) });
  // An earlier live read can still be returning the previous widget when a choice
  // commits. Do not let that response stand in for the read after the decision.
  await qc.cancelQueries({ queryKey: cardKeys.card(host.messageId), exact: true });
  return refreshCard(qc, host.messageId);
}

/** The same, unchanged between renders for the same card: a caller may build its `host` anew each time. */
function useRefreshConnectCard(host: ConnectHost): () => void {
  const qc = useQueryClient();
  const messageId = "messageId" in host ? host.messageId : null;
  const requestId = "requestId" in host ? host.requestId : "";
  return useCallback(
    () => void refreshConnectCard(qc, messageId === null ? { requestId } : { messageId }),
    [qc, messageId, requestId],
  );
}

// ---------------------------------------------------------------- the vendor round trip

/**
 * Sends the whole page to the vendor's authorize address (no popup, Pitfall 3). The way back is the server's: the
 * sign-in ends at the card's own chat (07.41 review IN-01). An address the page refuses to follow (not absolute https,
 * or http off an http page) throws `UnsafeAuthorizeUrlError`.
 */
function followAuthorizeUrl(raw: string): string {
  const target = safeAuthorizeUrl(raw, window.location.protocol);
  if (!target) throw new UnsafeAuthorizeUrlError();
  window.location.assign(target);
  return target;
}

/** One tap on a card. `confirmed`: the person ticked the address and who it is for (ADR-0194). */
export interface ConnectTap {
  requestId: string;
  actionHash: string;
  confirmed?: true;
}

/**
 * The sign-in tap (R-03: the tap is the consent to exactly the audience the hash binds): `POST …/sign-in {actionHash}`,
 * then the vendor's page: the whole page on the web, the system browser from the installed app (ADR-0169), where the
 * card stays on screen and is read again as the sign-in moves. A refused tap (expired, replaced, no longer allowed)
 * reads the card again so it shows the server's state.
 */
export function useConnectSignIn(host: ConnectHost) {
  const refresh = useRefreshConnectCard(host);
  return useMutation({
    mutationFn: ({ requestId, actionHash, confirmed }: ConnectTap) =>
      cardSignIn().start(requestId, actionHash, confirmed),
    onSuccess: (how) => {
      if (how === "installed") refresh();
    },
    onError: (err) => {
      if (!(err instanceof UnsafeAuthorizeUrlError)) refresh();
    },
  });
}

/**
 * ADR-0169: opens the provider's page again while this page waits for that card's sign-in in the system browser; null
 * otherwise. The card is read again once the wait ends, however it ended.
 */
export function useConnectReopen(host: ConnectHost, requestId: string): (() => void) | null {
  const refresh = useRefreshConnectCard(host);
  const waiting = useCardSignInWaiting(requestId);
  useEffect(() => (waiting ? refresh : undefined), [waiting, refresh]);
  return waiting ? () => cardSignIn().reopen(requestId) : null;
}

/** 07.41 review ME-02: while a sign-in waits on the vendor, the card is read again this often. */
export const CONNECT_PENDING_REFRESH_MS = 60_000;

/**
 * 07.41 review ME-02: a sign-in abandoned at the vendor (the person closed its page, or came back with the browser's Back)
 * never gets a callback. While the card shows the sign-in pending it is read again every minute, so the server's view
 * turns it into "You didn't finish signing in" with Try again once the sign-in's wait lapsed; a page restored from the
 * browser's back-forward cache forgets the tap it made (`onRestore`) and reads the card again at once.
 */
export function useConnectPendingRefresh(host: ConnectHost, pending: boolean, onRestore: () => void): void {
  const refresh = useRefreshConnectCard(host);
  const restore = useRef(onRestore);
  restore.current = onRestore;
  useEffect(() => {
    if (!pending) return;
    const timer = window.setInterval(refresh, CONNECT_PENDING_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [refresh, pending]);
  useEffect(() => {
    const onShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      restore.current();
      refresh();
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, [refresh]);
}

// ---------------------------------------------------------------- W1: choice (07.41-14)

/**
 * A choice: one chip tap, or a multi-select's commit (R-03: when sign-in is next, the commit is the sign-in itself, one
 * tap). `POST …/choose {actionHash, optionIds}` sends the card's own opaque ids only, never a label; the answer moves the
 * card on (`{next: "card"}`, read again) or is the vendor's authorize address (followed like the sign-in tap).
 */
export function useConnectChoose(host: ConnectHost) {
  const refresh = useRefreshConnectCard(host);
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
        followAuthorizeUrl(answer.authorizeUrl);
        return "vendor";
      }
      return "card";
    },
    onSuccess: (next) => {
      if (next === "card") refresh();
    },
    onError: (err) => {
      if (!(err instanceof UnsafeAuthorizeUrlError)) refresh();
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
export function useConnectSecretSubmit(host: ConnectHost) {
  const refresh = useRefreshConnectCard(host);
  const slot = useRef<string | null>(null);
  const mutation = useMutation({
    gcTime: 0,
    mutationFn: async ({ requestId, actionHash, confirmed }: ConnectTap) => {
      const value = slot.current;
      slot.current = null;
      if (!value) throw new Error("empty_secret");
      return api.post(connectRoute(requestId, "secret"), {
        body: { actionHash, value, ...(confirmed ? { confirmed } : {}) },
        schema: ConnectDecisionAnswer,
      });
    },
    onSettled: refresh,
  });
  const { mutate } = mutation;
  const submit = useCallback(
    (value: string, target: ConnectTap) => {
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
export function useConnectDecision(host: ConnectHost, requestId: string) {
  const settled = useRefreshConnectCard(host);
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
