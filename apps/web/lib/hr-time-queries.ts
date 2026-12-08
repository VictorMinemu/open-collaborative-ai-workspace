"use client";

import {
  EventTypes,
  HrClockUpdatedEvent,
  type HrCorrectionCreate,
  HrMyTime,
  HrTimeCorrection,
  HrTimeDayView,
  HrTimeWeek,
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
  week: (q: TimeWeekQuery) =>
    [
      ...hrKeys.all,
      "time",
      "week",
      q.start ?? "current",
      q.groupId ?? "all",
      q.only ?? "all",
      q.personId ?? "all",
    ] as const,
};

/** The team week asked for (null = the organization's current week, everyone, no filter). */
export interface TimeWeekQuery {
  start: string | null;
  groupId: string | null;
  personId: string | null;
  only: "anomalies" | "missing" | null;
}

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

/**
 * `GET /hr/time/week` (managers): the team's week as the server derives it; under `hrTimeKeys.all`, so a correction or
 * a decision (`invalidateTime`) refetches it.
 */
export function useTimeWeek(q: TimeWeekQuery) {
  return useQuery({
    queryKey: hrTimeKeys.week(q),
    queryFn: ({ signal }) => {
      const params = new URLSearchParams({
        ...(q.start ? { start: q.start } : {}),
        ...(q.groupId ? { groupId: q.groupId } : {}),
        ...(q.personId ? { personId: q.personId } : {}),
        ...(q.only ? { only: q.only } : {}),
      });
      const query = params.size > 0 ? `?${params}` : "";
      return api.get(`/api/v1/hr/time/week${query}`, { schema: HrTimeWeek, signal });
    },
    retry: noRetryOn4xx,
    refetchOnWindowFocus: true,
    placeholderData: (prev) => prev,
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
