"use client";
import {
  type ConnectorLoopback,
  type ConnectorOAuthCompletion,
  ConnectSignInAnswer,
  type ConnectSignInBody,
} from "@ocw/contracts";
import { useSyncExternalStore } from "react";
import { api, isApiError } from "./api";
import { getRuntimeConfig } from "./config";
import {
  completeInstalledSignIn,
  createInstalledSignIn,
  type LoopbackBridge,
  loopbackBridge,
} from "./connector-installed-signin";

/**
 * ADR-0169: the sign-in tap of a `connect` card. On the web the whole page goes to the provider. In the installed app the
 * system browser opens it, this page stays, and the sign-in finishes with the release main's loopback receives. One
 * sign-in per page and none tied to a card on screen: the person may read another chat while the browser is open.
 */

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

interface Deps {
  loopback: LoopbackBridge | null;
  post: typeof api.post;
  complete(flowId: string, release: string, signal: AbortSignal): Promise<ConnectorOAuthCompletion>;
  open(url: string): void;
  protocol(): string;
}

export function createCardSignIn({ loopback, post, complete, open, protocol }: Deps) {
  let waiting: { requestId: string; url: string } | null = null;
  let target = "";
  const listeners = new Set<() => void>();
  const installed = createInstalledSignIn({
    loopback,
    complete,
    open,
    onChange(state) {
      waiting = state.kind === "waiting" && state.subject ? { requestId: state.subject, url: target } : null;
      for (const listener of listeners) listener();
    },
  });
  return {
    /** `installed`: the browser is open and this page waits. `browser`: the page went to the provider. */
    start(requestId: string, actionHash: string, confirmed?: true): Promise<"installed" | "browser"> {
      const tap = (prepared?: ConnectorLoopback) => {
        const body: ConnectSignInBody = {
          actionHash,
          ...(prepared ? { loopback: prepared } : {}),
          ...(confirmed ? { confirmed } : {}),
        };
        return post(`/api/v1/connect/${encodeURIComponent(requestId)}/sign-in`, {
          body,
          schema: ConnectSignInAnswer,
        });
      };
      return installed.start(async (prepared) => {
        const answer = await tap(prepared).catch((err: unknown) => {
          // A workspace from before ADR-0169 refuses the extra field before it decides anything.
          if (prepared && isApiError(err, 400)) return tap();
          throw err;
        });
        const url = safeAuthorizeUrl(answer.authorizeUrl, protocol());
        if (!url) throw new UnsafeAuthorizeUrlError();
        target = url;
        return { ...answer, authorizeUrl: url };
      }, requestId);
    },
    /** The card whose sign-in this page waits for, or null. */
    waitingFor: () => waiting?.requestId ?? null,
    /** Opens the waiting sign-in's page again (the person closed it). The same sign-in, never a new one. */
    reopen(requestId: string) {
      if (waiting?.requestId === requestId) open(waiting.url);
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

let shared: ReturnType<typeof createCardSignIn> | undefined;
export function cardSignIn() {
  const workspace = getRuntimeConfig().workspace;
  shared ??= createCardSignIn({
    loopback: loopbackBridge(workspace?.connectorLoopback?.bind(workspace)),
    post: api.post,
    complete: completeInstalledSignIn,
    open: (url) => window.location.assign(url),
    protocol: () => window.location.protocol,
  });
  return shared;
}

const subscribeCardSignIn = (listener: () => void) => cardSignIn().subscribe(listener);

/** Whether this page waits for that card's sign-in in the system browser. */
export function useCardSignInWaiting(requestId: string): boolean {
  const waits = () => cardSignIn().waitingFor() === requestId;
  return useSyncExternalStore(subscribeCardSignIn, waits, waits);
}
