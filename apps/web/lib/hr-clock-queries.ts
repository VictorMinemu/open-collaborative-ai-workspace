"use client";

import {
  EventTypes,
  type HrClockAction,
  type HrClockStatus,
  HrClockUpdatedEvent,
  HrClockView,
  nextClockStatus,
  topic,
} from "@ocw/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, isApiError } from "./api";
import { hrKeys, noRetryOn4xx } from "./hr-queries";
import { useTopic } from "./realtime";

/**
 * 07.20-04 (D-02, D-20, D-34; PD-06, PD-25, PD-26): the clock's hooks. The server is the only source of the state and
 * the day's totals; a tap sends an action and a fresh client key, never a time it computed or a duration. The person's
 * other devices hear `hr.clock_updated` on their own `user:` stream and refetch.
 */
export const hrClockKeys = {
  clock: [...hrKeys.all, "clock"] as const,
};

/** `GET /hr/clock`: `{ available: false }` for anyone without a clock (the control then renders nothing). */
export function useHrClock(enabled: boolean) {
  return useQuery({
    queryKey: hrClockKeys.clock,
    enabled,
    queryFn: ({ signal }) => api.get("/api/v1/hr/clock", { schema: HrClockView, signal }),
    retry: noRetryOn4xx,
    refetchOnWindowFocus: true,
    // A safety net for a missed frame (a sleeping laptop); the realtime frame is the usual path.
    refetchInterval: 5 * 60_000,
  });
}

/** A tap's idempotency key: a fresh one per tap (PD-06); a network retry of the same request reuses it. */
function clientKey(): string {
  return crypto.randomUUID();
}

export interface ClockTap {
  action: HrClockAction;
  breakType?: string;
  /** The status the person saw when tapping: a 409 whose refetch already shows the result counts as done. */
  from: HrClockStatus;
}

/**
 * `POST /hr/clock`. On 409 `clock_state_changed` (another device tapped first) it refetches and resolves with the
 * fresh view when that already shows the state this tap meant to reach (PD-06); otherwise the error stands.
 */
export function useClockTap() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (tap: ClockTap): Promise<HrClockView> => {
      try {
        return await api.post("/api/v1/hr/clock", {
          schema: HrClockView,
          body: {
            action: tap.action,
            ...(tap.action === "break_start" && tap.breakType ? { breakType: tap.breakType } : {}),
            clientKey: clientKey(),
            clientAt: new Date().toISOString(),
            source: "sidebar",
          },
        });
      } catch (err) {
        if (!isApiError(err, 409) || err.code !== "clock_state_changed") throw err;
        const fresh = await qc.fetchQuery({
          queryKey: hrClockKeys.clock,
          queryFn: ({ signal }) => api.get("/api/v1/hr/clock", { schema: HrClockView, signal }),
          staleTime: 0,
        });
        if (fresh.available && fresh.status === nextClockStatus(tap.from, tap.action)) return fresh;
        throw err;
      }
    },
    onSuccess: (view) => qc.setQueryData(hrClockKeys.clock, view),
    onError: () => void qc.invalidateQueries({ queryKey: hrClockKeys.clock }),
  });
}

/** Refetches the clock when the person's own stream says it changed (another device, the agent, a correction). */
export function useHrClockLive(userId: string | null) {
  const qc = useQueryClient();
  useTopic(userId ? topic("user", userId) : null, (frame) => {
    if (frame.op !== "ev" || frame.type !== EventTypes.hrClockUpdated) return;
    if (!HrClockUpdatedEvent.safeParse(frame.data).success) return;
    void qc.invalidateQueries({ queryKey: hrClockKeys.clock });
  });
}
