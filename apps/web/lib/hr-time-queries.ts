"use client";

import {
  EventTypes,
  HrClockUpdatedEvent,
  type HrCorrectionCreate,
  HrMyTime,
  HrTimeCorrection,
  HrTimeDayView,
  topic,
} from "@ocw/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { hrClockKeys } from "./hr-clock-queries";
import { hrKeys, noRetryOn4xx } from "./hr-queries";
import { useTopic } from "./realtime";

/**
 * 07.20-11 (D-21, D-33, PD-25): the hooks of My time, the day sheet and the correction dialog. The API derives every
 * total and decides every correction; the browser sends taps as local times and a reason, never a duration. Plan 16
 * (the managers' Time tab) adds its own keys under `hrTimeKeys.all`.
 */
export const hrTimeKeys = {
  all: [...hrKeys.all, "time"] as const,
  mine: (weekOf: string | null) => [...hrKeys.all, "time", "mine", weekOf ?? "current"] as const,
  day: (personId: string | null, date: string) =>
    [...hrKeys.all, "time", "day", personId ?? "me", date] as const,
};

/** A correction as the dialog sends it (`personId` only in manager mode; `nextDay` only when true). */
export interface CorrectionBody {
  personId?: string;
  date: string;
  add: { kind: HrCorrectionCreate["add"][number]["kind"]; time: string; nextDay?: true }[];
  voidIds: string[];
  reason: string;
}

/** `GET /hr/time/mine?weekOf`: the caller's today, the week of `weekOf` (null = this week), unclosed days, entries. */
export function useMyTime(weekOf: string | null) {
  return useQuery({
    queryKey: hrTimeKeys.mine(weekOf),
    queryFn: ({ signal }) =>
      api.get(`/api/v1/hr/time/mine${weekOf ? `?${new URLSearchParams({ weekOf })}` : ""}`, {
        schema: HrMyTime,
        signal,
      }),
    retry: noRetryOn4xx,
    refetchOnWindowFocus: true,
    placeholderData: (prev) => prev,
  });
}

/** `GET /hr/time/day?personId&date`: one day's punches and History (`personId` null = the caller's own). */
export function useTimeDay(personId: string | null, date: string | null) {
  return useQuery({
    queryKey: hrTimeKeys.day(personId, date ?? ""),
    enabled: date !== null,
    queryFn: ({ signal }) => {
      const q = new URLSearchParams({ date: date ?? "", ...(personId ? { personId } : {}) });
      return api.get(`/api/v1/hr/time/day?${q}`, { schema: HrTimeDayView, signal });
    },
    retry: noRetryOn4xx,
  });
}

/** After a correction or a decision: My time, every open day and the rail's clock refetch. */
export function invalidateTime(qc: ReturnType<typeof useQueryClient>) {
  void qc.invalidateQueries({ queryKey: hrTimeKeys.all });
  void qc.invalidateQueries({ queryKey: hrClockKeys.clock });
}

/** `POST /hr/time/corrections`: the person's own fix (their submit is the confirmation) or a manager's correction. */
export function useCreateCorrection() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CorrectionBody) =>
      api.post("/api/v1/hr/time/corrections", { body, schema: HrTimeCorrection }),
    onSuccess: () => invalidateTime(qc),
  });
}

/** `POST /hr/time/corrections/:id/cancel`: the person withdraws their own pending fix. */
export function useCancelCorrection() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      api.post(`/api/v1/hr/time/corrections/${encodeURIComponent(id)}/cancel`, { schema: HrTimeCorrection }),
    onSettled: () => invalidateTime(qc),
  });
}

/** My time refetches when the person's own stream says their clock changed (a tap elsewhere, a correction applied). */
export function useHrTimeLive(userId: string | null) {
  const qc = useQueryClient();
  useTopic(userId ? topic("user", userId) : null, (frame) => {
    if (frame.op !== "ev" || frame.type !== EventTypes.hrClockUpdated) return;
    if (!HrClockUpdatedEvent.safeParse(frame.data).success) return;
    void qc.invalidateQueries({ queryKey: hrTimeKeys.all });
  });
}
