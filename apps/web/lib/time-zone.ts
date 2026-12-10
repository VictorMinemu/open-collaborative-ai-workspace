"use client";

import { isKnownTimeZone, MeResponse, type TimeZoneUpdate } from "@ocw/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { api } from "./api";
import { queryKeys } from "./queries";

/**
 * The person's time zone on the web (07.24 D-18, D-32; UI-SPEC § 10). Reminders, schedules, snoozes and the daily
 * summary use the zone stored for the person (`MeResponse.timeZone`); the browser only proposes it, once, when none is
 * stored, and the profile's Time zone section changes it like any other field.
 */

/**
 * The browser's IANA zone, or null when the runtime cannot tell. Never a fallback such as "UTC": a guessed zone would
 * be stored as the person's (unlike `browserTimeZone()`, which only seeds a form the person sees).
 */
export function deviceTimeZone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch {
    return null;
  }
}

/** One silent attempt per page load (session), whatever its outcome: no retry loop, the next load tries again. */
let attempted = false;

/** Tests only: forget this session's attempt. */
export function resetTimeZoneAttempt(): void {
  attempted = false;
}

/**
 * Sends the device's zone when the person has none stored (`current === null`). `undefined` is an older API that does
 * not send the field, never "unset", so nothing is sent. A zone this runtime does not know is never sent. The flag is
 * set before the request, so two callers in one tick send once; a failure is swallowed (no toast, no retry).
 */
export async function ensureTimeZoneOnce(
  current: string | null | undefined,
  deviceZone: string | null,
  put: (zone: string) => Promise<unknown>,
): Promise<void> {
  if (attempted || current !== null || !deviceZone || !isKnownTimeZone(deviceZone)) return;
  attempted = true;
  try {
    await put(deviceZone);
  } catch {
    // Silent by design (UI-SPEC § 10.1): the person keeps working; the next page load tries again.
  }
}

/** `PUT /api/v1/me/time-zone`: stores the caller's zone and returns the new `/me`, written to its cache. */
export function useSetTimeZone() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (timeZone: string) => {
      const body: TimeZoneUpdate = { timeZone };
      return api.put("/api/v1/me/time-zone", { body, schema: MeResponse });
    },
    onSuccess: (me) => qc.setQueryData(queryKeys.me, me),
  });
}

/** Once in the shell: the first signed-in page load of a person without a zone stores the browser's. */
export function useEnsureTimeZone(me: MeResponse): void {
  const { mutateAsync } = useSetTimeZone();
  const current = me.timeZone;
  useEffect(() => {
    void ensureTimeZoneOnce(current, deviceTimeZone(), mutateAsync);
  }, [current, mutateAsync]);
}
