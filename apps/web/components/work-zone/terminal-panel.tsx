"use client";

import { type RefObject, useLayoutEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import type { LiveSession } from "@/lib/use-live-session";
import { hostAvailable } from "./meta";
import type { LiveTerminal } from "./terminal-output";

const names = { stdout: "Standard output", stderr: "Standard error", combined: "Output" };

export type TerminalScroll = Pick<LiveTerminal, "commandId" | "attemptId" | "origin"> & {
  pinned: boolean;
  top: number;
};

export function restoreTerminalScroll(
  view: Pick<HTMLElement, "scrollTop" | "scrollHeight">,
  output: LiveTerminal,
  saved?: TerminalScroll,
) {
  view.scrollTop =
    saved &&
    !saved.pinned &&
    saved.commandId === output.commandId &&
    saved.attemptId === output.attemptId &&
    saved.origin === output.origin
      ? saved.top
      : view.scrollHeight;
}

export function TerminalPanel({
  state,
  position,
}: {
  state: LiveSession;
  position?: RefObject<TerminalScroll | undefined>;
}) {
  const online = hostAvailable(state.session);
  const allowed = state.canReadTerminal && !state.rightsPending;
  const output =
    allowed && online && state.terminal?.sessionId === state.session.id ? state.terminal : undefined;
  const scroll = useRef<HTMLDivElement>(null);
  const local = useRef<TerminalScroll | undefined>(undefined);
  const saved = position ?? local;
  useLayoutEffect(() => {
    const view = scroll.current;
    if (view && output) restoreTerminalScroll(view, output, saved.current);
    else saved.current = undefined;
  }, [output, saved]);
  if (!allowed) return null;
  const status = !online
    ? "Device disconnected"
    : !output
      ? "Waiting for command output"
      : output.complete
        ? "Command completed"
        : "Receiving output";
  return (
    <div data-testid="terminal-panel" className="flex h-full min-h-0 min-w-0 flex-col gap-3">
      <p className="text-sm text-muted-foreground" role="status">
        {status}
        {output?.gap && ". Some output is missing"}
        {output?.truncated && ". Output truncated"}
      </p>
      {output ? (
        <div
          ref={scroll}
          role="region"
          onScroll={({ currentTarget: view }) => {
            const { commandId, attemptId, origin } = output;
            saved.current = {
              commandId,
              attemptId,
              origin,
              pinned: view.scrollHeight - view.clientHeight - view.scrollTop <= 2,
              top: view.scrollTop,
            };
          }}
          aria-label="Command output"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: the read-only region needs its own keyboard scroll target.
          tabIndex={0}
          className="select-text scrollbar-thin min-h-0 flex-1 overflow-y-auto overscroll-contain rounded-lg border bg-muted/30 p-3 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        >
          {(["stdout", "stderr", "combined"] as const).map((stream) =>
            output[stream] ? (
              <div key={stream} className="mb-3 last:mb-0">
                <h3 className="mb-1 text-xs font-medium text-muted-foreground">{names[stream]}</h3>
                <pre className="whitespace-pre-wrap font-mono text-sm [overflow-wrap:anywhere]">
                  {output[stream]}
                </pre>
              </div>
            ) : null,
          )}
        </div>
      ) : (
        <p className="text-sm">Only live output appears here. Closing this panel clears it.</p>
      )}
      {output && (
        <Button
          type="button"
          variant="outline"
          className="h-auto min-h-[44px] max-w-full shrink-0 self-start whitespace-normal"
          onClick={() => {
            const view = scroll.current;
            if (!view) return;
            saved.current = undefined;
            view.scrollTop = view.scrollHeight;
            view.focus({ preventScroll: true });
          }}
        >
          Jump to latest
        </Button>
      )}
    </div>
  );
}
