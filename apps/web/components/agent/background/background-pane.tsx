"use client";
import { ListChecks, Target } from "lucide-react";
import Link from "next/link";
import { type ReactNode, useEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import type { ReadState } from "@/lib/background-keys";
import { AgentPagePane } from "../agent-page-pane";
import { touch } from "./review-sheet";

// A fresh authorized read unmounts the old revision, including the action
// that triggered it. Wait for the acknowledged revision before focusing the
// heading. A dismissed sheet restores a surviving opener on its own.
export function useBackgroundFocus(
  id: string | null,
  state: ReadState<unknown>["kind"],
  version: number | undefined,
  busy: boolean,
) {
  const heading = useRef<HTMLHeadingElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const restore = useRef<"opener" | { minVersion: number } | null>(id ? { minVersion: 1 } : null);
  useEffect(() => {
    if (!restore.current || busy || state === "loading") return;
    if (restore.current !== "opener" && version !== undefined && version < restore.current.minVersion) return;
    const target =
      restore.current === "opener" && opener.current?.isConnected ? opener.current : heading.current;
    restore.current = null;
    if (document.activeElement === document.body) target?.focus();
  }, [busy, state, version]);
  return {
    heading,
    rememberOpener() {
      opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    },
    cancel() {
      restore.current = "opener";
    },
    committed(minVersion: number) {
      restore.current = { minVersion };
    },
  };
}

export function BackgroundPane({
  agentName,
  page,
  backHref,
  backLabel = "All chats",
  children,
  state,
  status = "",
  actions,
  retry,
}: {
  agentName: string;
  page: "missions" | "follow-ups";
  backHref: string | null;
  backLabel?: string;
  children: ReactNode;
  state: ReadState<unknown>["kind"];
  status?: string;
  actions?: ReactNode;
  retry: () => void;
}) {
  const follow = page === "follow-ups";
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (state === "unavailable") root.current?.focus();
  }, [state]);
  return (
    <AgentPagePane
      page={page}
      title={follow ? "Follow-ups" : "Missions"}
      agentName={agentName}
      icon={follow ? ListChecks : Target}
      actions={state === "ready" ? actions : null}
      status={state === "ready" ? status : state === "loading" ? "Loading…" : ""}
      backHref={backHref}
      backLabel={backLabel}
    >
      {state === "ready" ? (
        children
      ) : state === "loading" ? (
        <div className="flex items-center gap-2 py-6 text-muted-foreground text-sm">
          <Spinner />
          Loading…
        </div>
      ) : (
        <div ref={root} tabIndex={-1} className="grid justify-items-start gap-4 py-6 text-sm outline-none">
          <p>{state === "unavailable" ? "This item is unavailable." : "Couldn’t load this page."}</p>
          {state === "error" ? (
            <Button variant="outline" className={touch} onClick={retry}>
              Retry
            </Button>
          ) : null}
          <Link className="inline-flex min-h-11 items-center underline" href={backHref ?? "/agent"}>
            Back
          </Link>
        </div>
      )}
    </AgentPagePane>
  );
}
