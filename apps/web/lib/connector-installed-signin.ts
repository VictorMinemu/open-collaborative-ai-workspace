"use client";
import { type ConnectorErrorCode, ConnectorOAuthCompletion } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { api, isApiError } from "./api";
import { capabilityKeys } from "./capability-queries";
import { connectorKeys } from "./connector-queries";
import { mcpKeys } from "./mcp-queries";

/**
 * ADR-0115: a connector sign-in started in the installed desktop app. The provider's page opens in the system browser
 * (an installed window turns a main-frame navigation into a safe external open), which has no desktop session. The
 * API parks the outcome under the flow id, and this asks for it every 2 seconds (and right away when the window
 * regains focus) for at most 10 minutes.
 */
export const INSTALLED_SIGNIN_POLL_MS = 2_000;
export const INSTALLED_SIGNIN_TIMEOUT_MS = 10 * 60_000;

/** `subject` is the caller's own label for what is being connected (a connector id), carried back unchanged. */
export type InstalledSignInState =
  | { kind: "idle" }
  | { kind: "waiting"; flowId: string; subject?: string }
  | { kind: "connected"; serverId: string; accountId: string }
  | { kind: "failed"; code: ConnectorErrorCode; subject?: string };

interface Deps {
  complete(flowId: string, signal: AbortSignal): Promise<ConnectorOAuthCompletion>;
  open(url: string): void;
  onChange(state: InstalledSignInState): void;
  target?: Pick<Window, "addEventListener" | "removeEventListener"> | undefined;
}

export interface InstalledSignIn {
  start(authorizeUrl: string, flowId: string, subject?: string): void;
  cancel(): void;
}

export function createInstalledSignIn({ complete, open, onChange, target }: Deps): InstalledSignIn {
  let active: { flowId: string; stop(): void } | null = null;

  function start(authorizeUrl: string, flowId: string, subject?: string) {
    const about = subject === undefined ? {} : { subject };
    active?.stop();
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let asking = false;
    const run = {
      flowId,
      stop() {
        controller.abort();
        clearTimeout(timer);
        clearTimeout(deadline);
        target?.removeEventListener("focus", onFocus);
        if (active === run) active = null;
      },
    };
    const live = () => active === run;
    const finish = (state: InstalledSignInState) => {
      if (!live()) return;
      run.stop();
      onChange(state);
    };
    const schedule = () => {
      clearTimeout(timer);
      if (live()) timer = setTimeout(() => void ask(), INSTALLED_SIGNIN_POLL_MS);
    };
    async function ask() {
      if (!live() || asking) return;
      asking = true;
      clearTimeout(timer);
      try {
        const answer = await complete(flowId, controller.signal);
        if (answer.status === "connected")
          finish({ kind: "connected", serverId: answer.serverId, accountId: answer.accountId });
        else if (answer.status === "failed") finish({ kind: "failed", code: answer.code, ...about });
        else schedule();
      } catch (err) {
        // Not this session's sign-in, or gone: it cannot finish here. A network blip just asks again.
        if (isApiError(err) && err.status >= 400 && err.status < 500)
          finish({ kind: "failed", code: "flow_expired", ...about });
        else schedule();
      } finally {
        asking = false;
      }
    }
    function onFocus() {
      void ask();
    }
    const deadline = setTimeout(
      () => finish({ kind: "failed", code: "flow_expired", ...about }),
      INSTALLED_SIGNIN_TIMEOUT_MS,
    );
    active = run;
    target?.addEventListener("focus", onFocus);
    onChange({ kind: "waiting", flowId, ...about });
    open(authorizeUrl);
    schedule();
  }

  return {
    start,
    cancel() {
      if (!active) return;
      active.stop();
      onChange({ kind: "idle" });
    },
  };
}

type Ended = Extract<InstalledSignInState, { kind: "connected" | "failed" }>;

/**
 * The installed sign-in for a page: its state, `start` with the start answer, and `cancel`. `onEnd` runs once when a
 * sign-in connects or fails (after the connector queries are refreshed on success). Stops on unmount.
 */
export function useInstalledConnectorSignIn(onEnd?: (end: Ended) => void) {
  const qc = useQueryClient();
  const [state, setState] = useState<InstalledSignInState>({ kind: "idle" });
  const ended = useRef(onEnd);
  ended.current = onEnd;
  const ref = useRef<InstalledSignIn | null>(null);
  if (!ref.current) {
    ref.current = createInstalledSignIn({
      complete: (flowId, signal) =>
        api.post("/api/v1/connectors/oauth/complete", {
          body: { flowId },
          signal,
          schema: ConnectorOAuthCompletion,
        }),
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
      target: typeof window === "undefined" ? undefined : window,
    });
  }
  useEffect(() => () => ref.current?.cancel(), []);
  const signIn = ref.current;
  return { state, start: signIn.start, cancel: signIn.cancel };
}
