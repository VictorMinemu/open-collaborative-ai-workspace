"use client";

import {
  HrAbsence,
  HrAbsenceCalendar,
  HrAbsenceList,
  HrAbsencePolicyList,
  HrAbsencePreview,
  type HrAbsenceStatus,
  HrAbsenceTypeList,
  HrCalendarList,
  HrHolidayList,
  HrMyAbsences,
} from "@ocw/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { hrKeys, noRetryOn4xx } from "./hr-queries";
import { useDebounced } from "./search-queries";

/**
 * 07.20-13 (D-28, D-29, D-33, D-41, PD-25, PD-27): the hooks of My time off, the request dialog and the managers'
 * Absences page, on the 07.20-09 API. The browser counts no day and no balance: working days, balances, the preview's
 * "left after this", the managers' balance after approval and the team overlap are all the server's (T-07.20-13-01).
 * Decisions go through the approvals route (`useDecideApproval`), never a route of their own.
 */
export const hrAbsenceKeys = {
  all: [...hrKeys.all, "absences"] as const,
  mine: (year: number | null) => [...hrKeys.all, "absences", "mine", year ?? "current"] as const,
  preview: (body: AbsenceRequestBody | null) => [...hrKeys.all, "absences", "preview", body] as const,
  list: (status: HrAbsenceStatus | "all") => [...hrKeys.all, "absences", "list", status] as const,
  calendar: (month: string, groupId: string | null) =>
    [...hrKeys.all, "absences", "calendar", month, groupId ?? "all"] as const,
  types: [...hrKeys.all, "absence-types"] as const,
  policies: [...hrKeys.all, "absence-policies"] as const,
  calendars: [...hrKeys.all, "calendars"] as const,
  holidays: (calendarId: string) => [...hrKeys.all, "calendars", calendarId, "holidays"] as const,
};

/** A request as the dialog sends it (`POST /hr/absences` and its preview); the caller's own, so no `personId`. */
export interface AbsenceRequestBody {
  typeKey: string;
  from: string;
  to: string;
  halfStart: boolean;
  halfEnd: boolean;
  note: string;
}

/** `GET /hr/absences/mine?year`: the caller's types, server-computed balances and absences (null = current year). */
export function useMyAbsences(year: number | null) {
  return useQuery({
    queryKey: hrAbsenceKeys.mine(year),
    queryFn: ({ signal }) =>
      api.get(
        `/api/v1/hr/absences/mine${year === null ? "" : `?${new URLSearchParams({ year: String(year) })}`}`,
        {
          schema: HrMyAbsences,
          signal,
        },
      ),
    retry: noRetryOn4xx,
    placeholderData: (prev) => prev,
  });
}

/** The preview's debounce: long enough to skip keystrokes in a date field, short enough to feel live. */
export const PREVIEW_DEBOUNCE_MS = 300;

/**
 * `POST /hr/absences/preview` (writes nothing): the request's working halves, the balance before and after and the
 * caller's own overlaps. `body` null (an invalid range) asks nothing. `loading` covers the debounce too, so the
 * dialog never offers Submit on a summary that belongs to other dates.
 */
export function useAbsencePreview(body: AbsenceRequestBody | null) {
  const debounced = useDebounced(body, PREVIEW_DEBOUNCE_MS);
  const settled = JSON.stringify(debounced) === JSON.stringify(body);
  const query = useQuery({
    queryKey: hrAbsenceKeys.preview(debounced),
    enabled: debounced !== null && settled,
    queryFn: ({ signal }) =>
      api.post("/api/v1/hr/absences/preview", { body: debounced, schema: HrAbsencePreview, signal }),
    retry: noRetryOn4xx,
    staleTime: 10_000,
  });
  const current = body !== null && settled;
  return {
    data: current ? query.data : undefined,
    error: current ? query.error : null,
    loading: body !== null && (!settled || query.isFetching),
  };
}

/** After a request, a cancel or a decision: My time off, the managers' list and calendar refetch. */
export function invalidateAbsences(qc: ReturnType<typeof useQueryClient>) {
  void qc.invalidateQueries({ queryKey: hrAbsenceKeys.all });
}

/** `POST /hr/absences`: the caller's own request (the managers review it). */
export function useRequestAbsence() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: AbsenceRequestBody) => api.post("/api/v1/hr/absences", { body, schema: HrAbsence }),
    onSuccess: () => invalidateAbsences(qc),
  });
}

/** `POST /hr/absences/:id/cancel`: the person withdraws their own pending request. */
export function useCancelAbsence() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      api.post(`/api/v1/hr/absences/${encodeURIComponent(id)}/cancel`, { schema: HrAbsence }),
    onSettled: () => invalidateAbsences(qc),
  });
}

/** `GET /hr/absence-types`: built-in and organization types (archived ones carry `archivedAt`). */
export function useAbsenceTypes(enabled = true) {
  return useQuery({
    queryKey: hrAbsenceKeys.types,
    enabled,
    queryFn: ({ signal }) => api.get("/api/v1/hr/absence-types", { schema: HrAbsenceTypeList, signal }),
    retry: noRetryOn4xx,
    staleTime: 60_000,
  });
}

/** `GET /hr/absence-policies`: one row per type × group (`daysPerYearHalves` null = Not set). */
export function useAbsencePolicies(enabled = true) {
  return useQuery({
    queryKey: hrAbsenceKeys.policies,
    enabled,
    queryFn: ({ signal }) => api.get("/api/v1/hr/absence-policies", { schema: HrAbsencePolicyList, signal }),
    retry: noRetryOn4xx,
  });
}

/** `GET /hr/calendars`: the organization's holiday calendars. */
export function useCalendars(enabled = true) {
  return useQuery({
    queryKey: hrAbsenceKeys.calendars,
    enabled,
    queryFn: ({ signal }) => api.get("/api/v1/hr/calendars", { schema: HrCalendarList, signal }),
    retry: noRetryOn4xx,
  });
}

/** `GET /hr/calendars/:id/holidays`: a calendar's live holidays. */
export function useHolidays(calendarId: string | null) {
  return useQuery({
    queryKey: hrAbsenceKeys.holidays(calendarId ?? ""),
    enabled: calendarId !== null,
    queryFn: ({ signal }) =>
      api.get(`/api/v1/hr/calendars/${encodeURIComponent(calendarId ?? "")}/holidays`, {
        schema: HrHolidayList,
        signal,
      }),
    retry: noRetryOn4xx,
  });
}

/** `GET /hr/absences?status` (managers): requests with the balance after approval and who else is away then. */
export function useAbsenceList(status: HrAbsenceStatus | null, enabled = true) {
  return useQuery({
    queryKey: hrAbsenceKeys.list(status ?? "all"),
    enabled,
    queryFn: ({ signal }) =>
      api.get(`/api/v1/hr/absences${status ? `?${new URLSearchParams({ status })}` : ""}`, {
        schema: HrAbsenceList,
        signal,
      }),
    retry: noRetryOn4xx,
    refetchOnWindowFocus: true,
  });
}

/** `GET /hr/absences/calendar?month&groupId` (managers): people × requested and approved absences, and holidays. */
export function useAbsenceCalendar(month: string, groupId: string | null, enabled = true) {
  return useQuery({
    queryKey: hrAbsenceKeys.calendar(month, groupId),
    enabled,
    queryFn: ({ signal }) => {
      const q = new URLSearchParams({ month, ...(groupId ? { groupId } : {}) });
      return api.get(`/api/v1/hr/absences/calendar?${q}`, { schema: HrAbsenceCalendar, signal });
    },
    retry: noRetryOn4xx,
    placeholderData: (prev) => prev,
  });
}
