"use client";
import type { PulseConfirmation, PulseView } from "@ocw/contracts";
import { Activity } from "lucide-react";
import { type Ref, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { isApiError } from "@/lib/api";
import { useBackgroundViewer } from "@/lib/background-viewer";
import { disablePulse, pulseProblem, useChangePulse, usePulse } from "@/lib/pulse-queries";
import { localCheck, resultNames } from "./follow-up-review";
import { PulseEditor } from "./pulse-editor";
import { PulseFacts } from "./pulse-facts";
import { actions, ReviewSheet, touch } from "./review-sheet";

export function PulseSummary({
  data,
  busy,
  editRef,
  edit,
  disable,
}: {
  data: PulseView;
  busy: boolean;
  editRef?: Ref<HTMLButtonElement>;
  edit: () => void;
  disable: () => void;
}) {
  return (
    <div className="grid min-w-0 gap-3 rounded-xl border p-4 text-sm">
      <div className={actions}>
        <Activity className="size-4" aria-hidden />
        <h2 className="font-semibold text-base">Pulse</h2>
        <span className="rounded-md bg-muted px-2 py-1 text-xs">{data.enabled ? "Enabled" : "Off"}</span>
      </div>
      <p>
        Check your follow-ups during working hours. You’ll only get a notice when something needs your
        attention.
      </p>
      <PulseFacts data={data} />
      {data.enabled ? (
        <p>
          Last result · {data.lastResult ? resultNames[data.lastResult] : "No checks yet"}
          {data.lastCheckedAt && data.settings
            ? ` · ${localCheck(data.lastCheckedAt, data.settings.timeZone)}`
            : ""}
        </p>
      ) : null}
      {data.enabled ? (
        <p className="text-muted-foreground">
          Turning Pulse off leaves your follow-ups and routines in place.
        </p>
      ) : null}
      <div className={actions}>
        <Button ref={editRef} className={touch} variant="outline" disabled={busy} onClick={edit}>
          {data.enabled ? "Edit" : "Set up pulse"}
        </Button>
        {data.enabled ? (
          <Button className={touch} variant="ghost" disabled={busy} onClick={disable}>
            Turn off
          </Button>
        ) : null}
      </div>
    </div>
  );
}

export function PulseSettings({ agentId, agentName }: { agentId: string; agentName: string }) {
  const viewer = useBackgroundViewer();
  return viewer ? <OwnerPulse key={`${viewer}/${agentId}`} agentId={agentId} agentName={agentName} /> : null;
}
function OwnerPulse({ agentId, agentName }: { agentId: string; agentName: string }) {
  const read = usePulse(agentId);
  const [editing, setEditing] = useState<PulseView | null>(null);
  const [problem, setProblem] = useState("");
  const previous = useRef<PulseConfirmation | undefined>(undefined);
  const opener = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const mutation = useChangePulse(agentId);
  const data = read.state.kind === "ready" ? read.state.data : undefined;
  const reset = data?.balance.resetAt;
  const next = data?.next[0];
  const retry = useRef(read.retry);
  retry.current = read.retry;
  useEffect(() => {
    if (!reset) return;
    const now = Date.now();
    const due = [Date.parse(reset), next ? Date.parse(next) : Infinity].filter((time) => time > now);
    if (!due.length) return;
    const timer = setTimeout(() => retry.current(), Math.min(2_147_483_647, Math.min(...due) - now + 1000));
    return () => clearTimeout(timer);
  }, [reset, next]);
  // Refetch hides the previous projection, including its trigger. Wait until
  // the replacement Edit or Retry button is mounted before restoring focus.
  useEffect(() => {
    if (editing || !restoreFocus.current || mutation.isPending || read.state.kind === "loading") return;
    restoreFocus.current = false;
    // The dialog restores a surviving trigger itself. Never schedule a
    // second focus move that could undo the user's first Tab after Cancel.
    if (document.activeElement === document.body) opener.current?.focus();
  }, [editing, mutation.isPending, read.state.kind]);
  if (read.state.kind === "unavailable") return null;
  const close = () => {
    restoreFocus.current = true;
    setEditing(null);
  };
  async function disable() {
    if (!data?.enabled || mutation.isPending) return;
    setProblem("");
    try {
      const input = disablePulse(data, previous.current);
      previous.current = input;
      await mutation.mutateAsync(input);
      if (mutation.live()) {
        restoreFocus.current = true;
        mutation.refreshAll();
      }
    } catch (e) {
      if (!mutation.live()) return;
      setProblem(isApiError(e) ? pulseProblem(e.status, e.code) : pulseProblem(0));
      if (isApiError(e, 409)) read.retry();
    }
  }
  return (
    <section aria-label="Pulse" className="mt-6 grid min-w-0 gap-3">
      {problem ? (
        <p role="alert" className="text-destructive text-sm">
          {problem}
        </p>
      ) : null}
      {data ? (
        <PulseSummary
          data={data}
          editRef={opener}
          edit={() => {
            setProblem("");
            setEditing(data);
          }}
          disable={disable}
          busy={mutation.isPending}
        />
      ) : read.state.kind === "error" ? (
        <div className={actions}>
          Couldn’t load Pulse.{" "}
          <Button ref={opener} className={touch} variant="outline" onClick={read.retry}>
            Retry
          </Button>
        </div>
      ) : (
        <p className="text-muted-foreground text-sm">Loading Pulse…</p>
      )}
      {editing ? (
        <ReviewSheet
          title={editing.enabled ? "Edit pulse" : "Set up pulse"}
          description={`Review working hours and the shared daily limit for ${agentName}.`}
          close={close}
        >
          <PulseEditor agentId={agentId} view={data ?? editing} reload={read.retry} close={close} />
        </ReviewSheet>
      ) : null}
    </section>
  );
}
