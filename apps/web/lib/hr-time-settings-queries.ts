"use client";

import {
  HrAbsencePolicy,
  type HrAbsencePolicyPut,
  HrAbsenceType,
  type HrAbsenceTypeCreate,
  type HrAbsenceTypePatch,
  HrCalendar,
  type HrCalendarCreate,
  HrHoliday,
  type HrHolidayCreate,
  HrHolidayPasteResult,
  HrWorkersChannelCreated,
} from "@ocw/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { chatKeys } from "./chat-queries";
import { hrAbsenceKeys, invalidateAbsences } from "./hr-absence-queries";
import { hrKeys } from "./hr-queries";

/**
 * 07.20-17 (D-05, D-27, D-29, D-30, D-41, D-44, PD-13, PD-25): the managers' configuration writes of HR › Settings on
 * the 07.20-05 and 07.20-09 API. Every route re-decides `hr.manage` (and `channel.create` for a new workers channel);
 * the browser only sends what the manager typed. Each write refreshes the 07.20-13 reads it changes, and anything that
 * moves balances or the team calendar (a policy, a holiday) also refreshes every absence view.
 */

const enc = encodeURIComponent;

/** `POST /hr/workers-channel { name }`: a new public channel with the HR agent in it, stored as the workers channel. */
export function useCreateWorkersChannel() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (name: string) =>
      api.post("/api/v1/hr/workers-channel", { body: { name }, schema: HrWorkersChannelCreated }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: hrKeys.settings });
      void qc.invalidateQueries({ queryKey: chatKeys.channels });
    },
  });
}

/** `POST /hr/calendars`: a new, empty holiday calendar. */
export function useCreateCalendar() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: HrCalendarCreate) => api.post("/api/v1/hr/calendars", { body, schema: HrCalendar }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: hrAbsenceKeys.calendars }),
  });
}

/** After a holiday write: the calendar list (its count), its holidays and every absence view (working days moved). */
function invalidateHolidays(qc: ReturnType<typeof useQueryClient>) {
  void qc.invalidateQueries({ queryKey: hrAbsenceKeys.calendars });
  invalidateAbsences(qc);
}

/** `POST /hr/calendars/:id/holidays`: one holiday (409 `holiday_exists` when the date is already there). */
export function useAddHoliday() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ calendarId, body }: { calendarId: string; body: HrHolidayCreate }) =>
      api.post(`/api/v1/hr/calendars/${enc(calendarId)}/holidays`, { body, schema: HrHoliday }),
    onSuccess: () => invalidateHolidays(qc),
  });
}

/** `POST /hr/calendars/:id/holidays/paste`: parsed server-side; answers added, skipped and refused lines. */
export function usePasteHolidays() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ calendarId, text }: { calendarId: string; text: string }) =>
      api.post(`/api/v1/hr/calendars/${enc(calendarId)}/holidays/paste`, {
        body: { text },
        schema: HrHolidayPasteResult,
      }),
    onSuccess: () => invalidateHolidays(qc),
  });
}

/** `DELETE /hr/calendars/:id/holidays/:holidayId` (204): soft removal; the date is free again. */
export function useRemoveHoliday() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ calendarId, holidayId }: { calendarId: string; holidayId: string }) =>
      api.del<unknown>(`/api/v1/hr/calendars/${enc(calendarId)}/holidays/${enc(holidayId)}`),
    onSettled: () => invalidateHolidays(qc),
  });
}

/** `PUT /hr/absence-policies`: one type × group replaced as a whole; setting days answers the policy question. */
export function usePutAbsencePolicy() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: HrAbsencePolicyPut) =>
      api.put("/api/v1/hr/absence-policies", { body, schema: HrAbsencePolicy }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: hrAbsenceKeys.policies });
      invalidateAbsences(qc);
    },
  });
}

/** `POST /hr/absence-types`: an organization type (never a built-in key). */
export function useCreateAbsenceType() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: HrAbsenceTypeCreate) =>
      api.post("/api/v1/hr/absence-types", { body, schema: HrAbsenceType }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: hrAbsenceKeys.types }),
  });
}

/** `PATCH /hr/absence-types/:key`: rename, paid or archive an organization type (built-ins answer 400). */
export function usePatchAbsenceType() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ key, body }: { key: string; body: HrAbsenceTypePatch }) =>
      api.patch(`/api/v1/hr/absence-types/${enc(key)}`, { body, schema: HrAbsenceType }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: hrAbsenceKeys.types });
      invalidateAbsences(qc);
    },
  });
}
