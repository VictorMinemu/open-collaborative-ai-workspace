"use client";
import {
  type ConnectorErrorCode,
  ConnectorLoopback,
  type ConnectorLoopbackCommand,
  ConnectorLoopbackResult,
  ConnectorOAuthCompletion,
  type ConnectStartResponse,
} from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { api, isApiError } from "./api";
import { capabilityKeys } from "./capability-queries";
import { getRuntimeConfig } from "./config";
import { connectorKeys } from "./connector-queries";
import { mcpKeys } from "./mcp-queries";

/**
 * ADR-0116: a connector sign-in started in the installed desktop app. Main opens a one-shot 127.0.0.1 listener and
 * the start request carries its port and flow token. The provider's page opens in the system browser; after consent
 * the API parks the code and sends that browser to the listener with a one-time release, which only a browser on
 * this machine can deliver. With the release, this redeems the sign-in (`POST /connectors/oauth/complete`). Without a
 * desktop loopback (the web app, an older desktop) the start goes out bare and the page simply goes to the provider.
 */
export const INSTALLED_SIGNIN_RETRY_MS = 1_000;
const COMPLETE_ATTEMPTS = 3;

/** `subject` is the caller's own label for what is being connected (a connector id), carried back unchanged. */
export type InstalledSignInState =
  | { kind: "idle" }
  | { kind: "waiting"; flowId: string; subject?: string }
  | { kind: "connected"; serverId: string; accountId: string }
  | { kind: "failed"; code: ConnectorErrorCode; subject?: string };

/** Main's loopback, as the page sees it (validated; anything odd means no loopback). */
export interface LoopbackBridge {
  prepare(): Promise<ConnectorLoopback | null>;
  wait(flowToken: string): Promise<ConnectorLoopbackResult>;
  cancel(flowToken: string): void;
}

/** Adapts the workspace bridge's `connectorLoopback` call; null when the desktop has none. */
export function loopbackBridge(
  call: ((command: ConnectorLoopbackCommand) => Promise<unknown>) | undefined,
): LoopbackBridge | null {
  if (!call) return null;
  return {
    async prepare() {
      const answer = await call({ op: "prepare" }).catch(() => null);
      const parsed = ConnectorLoopback.safeParse(answer);
      return parsed.success ? parsed.data : null;
    },
    async wait(flowToken) {
      const answer = await call({ op: "await", flowToken }).catch(() => null);
      const parsed = ConnectorLoopbackResult.safeParse(answer);
      return parsed.success ? parsed.data : { ok: false, reason: "cancelled" };
    },
    cancel(flowToken) {
      void call({ op: "cancel", flowToken }).catch(() => null);
    },
  };
}

type StartAnswer = Pick<ConnectStartResponse, "authorizeUrl" | "flowId">;

interface Deps {
  loopback: LoopbackBridge | null | undefined;
  complete(flowId: string, release: string, signal: AbortSignal): Promise<ConnectorOAuthCompletion>;
  open(url: string): void;
  onChange(state: InstalledSignInState): void;
}

export interface InstalledSignIn {
  /**
   * Starts a sign-in: `request` sends the start (with the loopback when there is one). Resolves `installed` when the
   * sign-in now waits for the release, `browser` when the page went to the provider the ordinary way; a refused start
   * rejects and opens nothing.
   */
  start(
    request: (loopback: ConnectorLoopback | undefined) => Promise<StartAnswer>,
    subject?: string,
  ): Promise<"installed" | "browser">;
  cancel(): void;
}

export function createInstalledSignIn({ loopback, complete, open, onChange }: Deps): InstalledSignIn {
  let active: { stop(): void } | null = null;
  const stopActive = () => {
    const run = active;
    active = null;
    run?.stop();
  };

  async function start(
    request: (loopback: ConnectorLoopback | undefined) => Promise<StartAnswer>,
    subject?: string,
  ): Promise<"installed" | "browser"> {
    const about = subject === undefined ? {} : { subject };
    stopActive();
    const prepared = loopback ? await loopback.prepare() : null;
    let answer: StartAnswer;
    try {
      answer = await request(prepared ?? undefined);
    } catch (err) {
      if (prepared) loopback?.cancel(prepared.flowToken);
      throw err;
    }
    const { authorizeUrl, flowId } = answer;
    if (!prepared || !flowId) {
      if (prepared) loopback?.cancel(prepared.flowToken);
      open(authorizeUrl);
      return "browser";
    }
    const controller = new AbortController();
    let retry: ReturnType<typeof setTimeout> | undefined;
    const run = {
      stop() {
        controller.abort();
        clearTimeout(retry);
        loopback?.cancel(prepared.flowToken);
      },
    };
    const live = () => active === run;
    const finish = (state: InstalledSignInState) => {
      if (!live()) return;
      active = null;
      run.stop();
      onChange(state);
    };
    // Another start may have begun while this one was preparing: the newest one wins.
    stopActive();
    active = run;
    onChange({ kind: "waiting", flowId, ...about });
    open(authorizeUrl);

    const redeem = async (release: string, attempt: number): Promise<void> => {
      if (!live()) return;
      try {
        const result = await complete(flowId, release, controller.signal);
        if (result.status === "connected")
          finish({ kind: "connected", serverId: result.serverId, accountId: result.accountId });
        else finish({ kind: "failed", code: result.code, ...about });
      } catch (err) {
        // Not this session's sign-in, or gone: it cannot finish here. A network blip tries again, a few times.
        if ((isApiError(err) && err.status >= 400 && err.status < 500) || attempt >= COMPLETE_ATTEMPTS)
          finish({ kind: "failed", code: "flow_expired", ...about });
        else if (live())
          retry = setTimeout(() => void redeem(release, attempt + 1), INSTALLED_SIGNIN_RETRY_MS);
      }
    };
    void loopback?.wait(prepared.flowToken).then((result) => {
      if (!live()) return;
      if (result.ok) void redeem(result.release, 1);
      else if (result.reason === "timeout") finish({ kind: "failed", code: "flow_expired", ...about });
      else finish({ kind: "idle" });
    });
    return "installed";
  }

  return {
    start,
    cancel() {
      if (!active) return;
      const run = active;
      active = null;
      run.stop();
      onChange({ kind: "idle" });
    },
  };
}

/** Redeems an installed sign-in with the release this machine's loopback received. */
export const completeInstalledSignIn = (flowId: string, release: string, signal: AbortSignal) =>
  api.post("/api/v1/connectors/oauth/complete", {
    body: { flowId, release },
    signal,
    schema: ConnectorOAuthCompletion,
  });

type Ended = Extract<InstalledSignInState, { kind: "connected" | "failed" }>;

/**
 * The installed sign-in for a page: its state, `start` with the start request, and `cancel`. `onEnd` runs once when a
 * sign-in connects or fails (after the connector queries are refreshed on success). Stops on unmount.
 */
export function useInstalledConnectorSignIn(onEnd?: (end: Ended) => void) {
  const qc = useQueryClient();
  const [state, setState] = useState<InstalledSignInState>({ kind: "idle" });
  const ended = useRef(onEnd);
  ended.current = onEnd;
  const ref = useRef<InstalledSignIn | null>(null);
  if (!ref.current) {
    const workspace = typeof window === "undefined" ? undefined : getRuntimeConfig().workspace;
    ref.current = createInstalledSignIn({
      loopback: loopbackBridge(workspace?.connectorLoopback?.bind(workspace)),
      complete: completeInstalledSignIn,
      open: (url) => window.location.assign(url),
      onChange: (next) => {
        setState(next);
        if (next.kind === "connected")
          for (const queryKey of [
            connectorKeys.list,
            connectorKeys.shares,
            capabilityKeys.all,
            mcpKeys.servers,
          ])
            void qc.invalidateQueries({ queryKey });
        if (next.kind === "connected" || next.kind === "failed") ended.current?.(next);
      },
    });
  }
  useEffect(() => () => ref.current?.cancel(), []);
  const signIn = ref.current;
  return { state, start: signIn.start, cancel: signIn.cancel };
}
