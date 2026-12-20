"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { isApiError } from "@/lib/api";

export const meetings = "/api/v1/me/meetings";
export const field =
  "min-h-11 w-full min-w-0 rounded-md border bg-background px-3 text-base outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40 md:text-sm";
export const action = "min-h-11 max-w-full whitespace-normal";
export const lost = (err: unknown) => isApiError(err) && [401, 403, 404, 410].includes(err.status);
const messages: Record<string, string> = {
  meeting_changed: "The source changed. Choose it again.",
  meeting_model_unavailable: "This model is unavailable. Choose another model.",
  meeting_invalid_output: "The response could not be verified. Check the source before trying again.",
  meeting_limit: "Your daily limit has been reached. Try again after the UTC reset.",
  meeting_approval_required: "Access needs a separate approval. Use the connector’s review screen.",
  meeting_needs_reconnect: "Reconnect this account to continue.",
  meeting_partial: "The transcript is incomplete. Choose another recording.",
  meeting_too_large: "Choose a shorter clip or a prepared transcript.",
  meeting_fields: "Choose fewer sections with at least one note.",
  meeting_segment_changed: "Check the current audio part before trying again.",
};
export function meetingError(error: unknown) {
  if (lost(error)) return "This item is no longer available to you.";
  if (isApiError(error)) {
    if (Object.hasOwn(messages, error.code)) return messages[error.code]!;
    if (error.status === 429) return "This limit has been reached. Wait before trying again.";
    if (error.status === 409) return "This item changed. Reopen it to review the current version.";
    if (error.status === 413) return messages.meeting_too_large!;
  }
  return "Could not finish. Check your connection before trying again.";
}

/** A single volatile reader or explicit action per surface. Never submit
 * twice for a second tap, retry on reconnect, or retain a failed payload. */
export function useMeetingRequest() {
  const active = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const cancel = useCallback(() => {
    active.current?.abort();
    active.current = null;
    setBusy(false);
    setError("");
  }, []);
  useEffect(
    () => () => {
      active.current?.abort();
      active.current = null;
    },
    [],
  );
  const run = useCallback(
    async (work: (signal: AbortSignal) => Promise<void>, fail?: (err: unknown) => void) => {
      if (active.current) return;
      const controller = new AbortController();
      active.current = controller;
      setBusy(true);
      setError("");
      try {
        await work(controller.signal);
      } catch (err) {
        if (!controller.signal.aborted) {
          setError(meetingError(err));
          fail?.(err);
        }
      } finally {
        if (active.current === controller) {
          active.current = null;
          setBusy(false);
        }
      }
    },
    [],
  );
  return { busy, error, run, cancel };
}
