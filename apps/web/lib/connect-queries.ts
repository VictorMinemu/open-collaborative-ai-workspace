"use client";

import { ConnectSignInAnswer, isAgentCardRoute } from "@ocw/contracts";
import { type QueryClient, useMutation, useQueryClient } from "@tanstack/react-query";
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
      const target = safeAuthorizeUrl(answer.authorizeUrl, window.location.protocol);
      if (!target) throw new UnsafeAuthorizeUrlError();
      const { pathname, search, hash } = window.location;
      rememberConnectCardReturn(requestId, `${pathname}${search}${hash}`);
      window.location.assign(target);
      return target;
    },
    onError: (err) => {
      if (!(err instanceof UnsafeAuthorizeUrlError)) void refreshConnectCard(qc, messageId);
    },
  });
}
