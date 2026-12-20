"use client";
import { useEffect, useRef } from "react";
import { useTaskBackground } from "@/lib/task-queries";
import { HelpersPanel, helperStatus } from "./helpers-panel";
import { MissionProgress } from "./mission-progress";

export function TaskBackground({
  taskId,
  agentId,
  version,
}: {
  taskId: string;
  agentId: string;
  version: number;
}) {
  const { state, retry } = useTaskBackground(agentId, taskId, version);
  // A live card update may unmount the confirmation before its HTTP
  // response arrives. Keep only its target ID across that checked read.
  const pendingStop = useRef<string | null>(null);
  const view = state.kind === "ready" ? state.data : null;
  const live = useRef<HTMLSpanElement>(null);
  const previous = useRef(new Map<string, string>());
  useEffect(() => {
    if (!live.current) return;
    if (!view) {
      live.current.textContent = "";
      if (state.kind !== "loading") {
        previous.current.clear();
        pendingStop.current = null;
      }
      return;
    }
    const changed = view.helpers.filter((h) => previous.current.get(h.id) !== h.status);
    previous.current = new Map(view.helpers.map((h) => [h.id, h.status]));
    live.current.textContent = changed.map((h) => `${h.name}, ${helperStatus[h.status]}`).join(". ");
  }, [view, state.kind]);
  // Announce simultaneous completions together after one checked read.
  return (
    <div className="min-w-0">
      <span ref={live} role="status" aria-atomic="true" className="sr-only" />
      {view ? (
        <>
          {view.mission ? <MissionProgress view={view.mission} compact /> : null}
          <HelpersPanel
            agentId={agentId}
            taskId={taskId}
            helpers={view.helpers}
            unavailable={view.unavailable}
            pendingStop={pendingStop}
          />
        </>
      ) : (
        <p className="border-t px-3.5 py-3 text-muted-foreground text-sm">
          {state.kind === "loading" ? (
            "Loading progress…"
          ) : state.kind === "error" ? (
            <button type="button" className="min-h-11 underline" onClick={retry}>
              Retry
            </button>
          ) : (
            "This item is unavailable."
          )}
        </p>
      )}
    </div>
  );
}
