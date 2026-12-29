"use client";

import type { WorkSessionDraft } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/panel-dialog";
import { isApiError } from "@/lib/api";
import { dateTimeText } from "@/lib/clock";
import { useRealtimeStatus } from "@/lib/realtime";
import { unresolved, type WorkLaunch } from "@/lib/work-admission";
import { currentCheckoutViewer, refreshAfterStart } from "@/lib/workzone-queries";

const messages = {
  pending: "Waiting for the device owner",
  accepted: "The device owner approved your request",
  promoting: "Starting your session",
  activated: "You no longer have access to this session",
  rejected: "The device owner declined your request",
  withdrawn: "You withdrew this request",
  expired: "Your request expired",
  failed: "Your session could not start",
} satisfies Record<WorkSessionDraft["state"], string>;

interface PanelProps {
  receipt: WorkSessionDraft | null;
  problem: string | null;
  busy: boolean;
  withdraw(): void;
  dismiss(): void;
  check(): void;
  retry?: (() => void) | undefined;
}

export function AdmissionPanel({ receipt, problem, busy, withdraw, dismiss, check, retry }: PanelProps) {
  const waiting = receipt?.state === "pending";
  const ended = !!receipt && !unresolved(receipt.state);
  const heading = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  return (
    <>
      <DialogHeader data-testid="launch-request">
        <DialogTitle>
          <span className="block outline-none" ref={heading} tabIndex={-1} aria-live="polite">
            {receipt ? messages[receipt.state] : "Checking your request"}
          </span>
        </DialogTitle>
        <DialogDescription>
          {waiting
            ? "The owner can review the project, runtime and mode. Your message stays private while you wait."
            : ended
              ? "Close this window to return to Work Zone."
              : "This window will open your session when it is ready."}
        </DialogDescription>
      </DialogHeader>
      <DialogBody>
        {waiting && (
          <p className="text-sm text-muted-foreground">
            Request expires{" "}
            <time dateTime={receipt.expiresAt}>{dateTimeText(new Date(receipt.expiresAt))}</time>.
          </p>
        )}
        {problem && (
          <p role="alert" className="text-sm text-destructive">
            {problem}
          </p>
        )}
      </DialogBody>
      <DialogFooter className="max-lg:[&_button]:h-11 max-lg:[&_button]:min-w-11">
        <Button variant="outline" disabled={busy} onClick={dismiss}>
          Close
        </Button>
        {!ended && (
          <Button variant="outline" disabled={busy} onClick={check}>
            Check again
          </Button>
        )}
        {!ended && retry && (
          <Button disabled={busy} onClick={retry}>
            Retry request
          </Button>
        )}
        {waiting && !problem && Date.parse(receipt.expiresAt) > Date.now() && (
          <Button disabled={busy} onClick={withdraw}>
            Withdraw request
          </Button>
        )}
      </DialogFooter>
    </>
  );
}

export interface WaitingLaunch {
  viewer: string;
  launch: WorkLaunch;
  receipt: WorkSessionDraft | null;
  retry?: () => Promise<void>;
  onReady?: (id: string) => void;
}

/** Each check is private to this dialog and login. It never hydrates the shared session cache. */
export function AdmissionRequest({
  attempt,
  dismiss,
  openSession,
}: {
  attempt: WaitingLaunch;
  dismiss(done: boolean): void;
  openSession(id: string): void;
}) {
  const { launch, viewer, retry } = attempt;
  const qc = useQueryClient();
  const connection = useRealtimeStatus();
  const [receipt, setReceipt] = useState(attempt.receipt?.state === "activated" ? null : attempt.receipt);
  const [problem, setProblem] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);
  const [turn, refresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const action = useRef(false);
  const read = useRef<AbortController | null>(null);
  const callbacks = useRef({ attempt, openSession });
  useEffect(() => {
    callbacks.current = { attempt, openSession };
  }, [attempt, openSession]);
  const done = !!receipt && !unresolved(receipt.state);

  useEffect(() => {
    if (busy || done || viewer !== currentCheckoutViewer(qc)) return;
    if (connection === "open" || turn > 0) {
      setMissing(false);
      setProblem(null);
    }
    const controller = new AbortController();
    read.current = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const live = () => !controller.signal.aborted && viewer === currentCheckoutViewer(qc);
    async function poll() {
      if (!live()) return;
      let delay = 3000;
      try {
        const result = await launch.status(controller.signal);
        if (!live()) return;
        setProblem(null);
        setMissing(false);
        if (result.activeSessionId) {
          controller.abort();
          void refreshAfterStart(qc);
          callbacks.current.attempt.onReady?.(result.activeSessionId);
          callbacks.current.openSession(result.activeSessionId);
          return;
        }
        if (!("requestId" in result)) return;
        setReceipt(result);
        if (!unresolved(result.state)) return;
        const remaining = Date.parse(result.expiresAt) - Date.now();
        if (remaining > 0) delay = Math.min(remaining + 50, delay);
      } catch (error) {
        if (!live()) return;
        if (isApiError(error, 404) || isApiError(error, 403)) {
          setMissing(true);
          setProblem("This request could not be found. Check again or return to Work Zone.");
          return;
        }
        setProblem("Could not check the request. We’ll try again.");
        delay = 5000;
      }
      if (live()) timer = setTimeout(poll, delay);
    }
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [launch, viewer, qc, connection, turn, busy, done]);

  async function perform(change: () => Promise<void>) {
    if (action.current || viewer !== currentCheckoutViewer(qc)) return;
    action.current = true;
    read.current?.abort();
    setBusy(true);
    try {
      await change();
    } catch {
      setProblem("This request may have changed. Checking again.");
    } finally {
      action.current = false;
      setBusy(false);
      refresh((n) => n + 1);
    }
  }

  return (
    <AdmissionPanel
      receipt={receipt}
      busy={busy}
      problem={problem}
      check={() => refresh((n) => n + 1)}
      dismiss={() => dismiss(done || missing)}
      retry={
        (missing || receipt?.state === "accepted" || receipt?.state === "promoting") && retry
          ? () => void perform(retry)
          : undefined
      }
      withdraw={() => {
        if (receipt?.state !== "pending" || Date.parse(receipt.expiresAt) <= Date.now()) return;
        void perform(async () => {
          await launch.withdraw(receipt.revision);
          setReceipt({ ...receipt, state: "withdrawn" });
          setProblem(null);
        });
      }}
    />
  );
}
