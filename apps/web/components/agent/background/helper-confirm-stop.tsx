"use client";
import type { HelperView } from "@ocw/contracts";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { isApiError } from "@/lib/api";
import { useBackgroundWrite } from "@/lib/background-write";
import { helperStopId, stopTaskHelper } from "@/lib/task-queries";
import { actions, ReviewSheet, touch } from "./review-sheet";

export function HelperConfirmStop({
  agentId,
  taskId,
  helper,
  submitting,
  close,
}: {
  agentId: string;
  taskId: string;
  helper: HelperView;
  submitting: () => void;
  close: (stopped: boolean) => void;
}) {
  const [input] = useState(() => helperStopId(helper.id));
  const stop = useBackgroundWrite(agentId, "tasks", async (request: typeof input) => ({
    ...(await stopTaskHelper(taskId, request)),
    agentId,
  }));
  const submit = () => {
    submitting();
    stop.mutate(input, {
      onSuccess: () => {
        if (!stop.live()) return;
        close(true);
        stop.invalidate();
      },
    });
  };
  const gone = stop.isError && isApiError(stop.error) && [401, 403, 404, 410].includes(stop.error.status);
  return (
    <ReviewSheet
      title={`Stop ${helper.name}?`}
      description="Only this helper will stop. The task and other helpers will continue. Actions already completed will stay in effect."
      close={() => {
        if (!stop.isPending) close(false);
      }}
    >
      {stop.isError ? (
        <p role="alert" className="text-destructive text-sm">
          {gone ? "This item is unavailable." : "Couldn’t stop this helper. Check its status and try again."}
        </p>
      ) : null}
      <div className={actions}>
        <Button className={touch} variant="outline" disabled={stop.isPending} onClick={() => close(false)}>
          Cancel
        </Button>
        <Button className={touch} variant="destructive" disabled={stop.isPending || gone} onClick={submit}>
          {stop.isPending ? "Stopping…" : `Stop ${helper.name}`}
        </Button>
      </div>
    </ReviewSheet>
  );
}
