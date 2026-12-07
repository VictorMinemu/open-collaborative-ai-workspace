"use client";

import {
  HrAccess,
  HrBuildAccepted,
  HrGroup,
  type HrGroupCreate,
  type HrGroupPatch,
  HrHistory,
  type HrInputsPut,
  HrLog,
  HrManagers,
  type HrManualRateCreate,
  HrManualRateResult,
  HrMe,
  HrMonthlyInputs,
  HrMonthProgress,
  HrMonthReopened,
  HrMonthSummary,
  HrMonthView,
  HrPayRoute,
  type HrPayRouteCreate,
  type HrPayRoutePatch,
  HrPerson,
  type HrPersonCreate,
  HrRaiseRule,
  HrSettings,
  type HrSettingsPatch,
  type HrSetupRequest,
  HrTerms,
  type HrTermsCreate,
} from "@ocw/contracts";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, isApiError } from "./api";

/**
 * 07.19 (D-31, ADR-0054): every HR hook; the API decides everything. Tabs, buttons and cards only mirror what
 * `GET /hr/access` answered; each route re-decides `hr.read` / `hr.manage` / `rule.manage` server-side, and the
 * browser never computes an amount.
 */
export const hrKeys = {
  all: ["hr"] as const,
  access: ["hr", "access"] as const,
  me: ["hr", "me"] as const,
  settings: ["hr", "settings"] as const,
  groups: ["hr", "groups"] as const,
  routes: ["hr", "routes"] as const,
  managers: ["hr", "managers"] as const,
  /** Every person-scoped key nests under this one, so one invalidation refreshes the directory and every person. */
  people: ["hr", "people"] as const,
  person: (id: string) => ["hr", "people", id] as const,
  terms: (id: string) => ["hr", "people", id, "terms"] as const,
  history: (id: string) => ["hr", "people", id, "history"] as const,
  log: (id: string) => ["hr", "people", id, "log"] as const,
  raiseRules: (id: string) => ["hr", "people", id, "raise-rules"] as const,
  inputs: (id: string, period: string) => ["hr", "people", id, "inputs", period] as const,
  months: ["hr", "months"] as const,
  /** One month's view and its progress nest under `months`, so one invalidation refreshes the whole Month tab. */
  month: (period: string) => ["hr", "months", period] as const,
  monthProgress: (period: string) => ["hr", "months", period, "progress"] as const,
};

export function noRetryOn4xx(failureCount: number, err: unknown): boolean {
  if (isApiError(err) && err.status >= 400 && err.status < 500) return false;
  return failureCount < 1;
}

/** `GET /hr/access`: set up, manager, route operator, own record, the HR agent and who may edit HR managers. */
export function useHrAccess(enabled = true) {
  return useQuery({
    queryKey: hrKeys.access,
    enabled,
    queryFn: ({ signal }) => api.get("/api/v1/hr/access", { schema: HrAccess, signal }),
    retry: noRetryOn4xx,
    staleTime: 30_000,
  });
}

/** `GET /hr/me`: the caller's own record, current terms and last payments (always read as themselves). */
export function useHrMe() {
  return useQuery({
    queryKey: hrKeys.me,
    queryFn: ({ signal }) => api.get("/api/v1/hr/me", { schema: HrMe, signal }),
    retry: noRetryOn4xx,
  });
}

/** `GET /hr/settings` (managers): the HR agent, the pay run calendar and the next run. */
export function useHrSettings(enabled = true) {
  return useQuery({
    queryKey: hrKeys.settings,
    enabled,
    queryFn: ({ signal }) => api.get("/api/v1/hr/settings", { schema: HrSettings, signal }),
    retry: noRetryOn4xx,
  });
}

/** `POST /hr/setup` (managers): creates the HR agent (and preset A when asked); access, settings and bots change. */
export function useSetupHr() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: HrSetupRequest) => api.post("/api/v1/hr/setup", { body, schema: HrSettings }),
    onSuccess: (settings) => {
      qc.setQueryData(hrKeys.settings, settings);
      void qc.invalidateQueries({ queryKey: hrKeys.all });
      void qc.invalidateQueries({ queryKey: ["agents"] });
    },
  });
}

/** `PATCH /hr/settings` (managers): only the fields that changed; the API answers the new next run. */
export function usePatchHrSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: HrSettingsPatch) => api.patch("/api/v1/hr/settings", { body, schema: HrSettings }),
    onSuccess: (settings) => {
      qc.setQueryData(hrKeys.settings, settings);
      void qc.invalidateQueries({ queryKey: hrKeys.access });
    },
  });
}

const HrGroupList = HrGroup.array();
const HrPayRouteList = HrPayRoute.array();

/** `GET /hr/groups`: every group, archived ones included (marked). */
export function useHrGroups(enabled = true) {
  return useQuery({
    queryKey: hrKeys.groups,
    enabled,
    queryFn: ({ signal }) => api.get("/api/v1/hr/groups", { schema: HrGroupList, signal }),
    retry: noRetryOn4xx,
  });
}

/** `GET /hr/pay-routes`: every pay route, archived ones included (marked). */
export function useHrRoutes(enabled = true) {
  return useQuery({
    queryKey: hrKeys.routes,
    enabled,
    queryFn: ({ signal }) => api.get("/api/v1/hr/pay-routes", { schema: HrPayRouteList, signal }),
    retry: noRetryOn4xx,
  });
}

/** `GET /hr/managers` (HR managers): admins by role and members an admin added. */
export function useHrManagers(enabled = true) {
  return useQuery({
    queryKey: hrKeys.managers,
    enabled,
    queryFn: ({ signal }) => api.get("/api/v1/hr/managers", { schema: HrManagers, signal }),
    retry: noRetryOn4xx,
  });
}

export type SaveGroupInput = { id: null; body: HrGroupCreate } | { id: string; body: HrGroupPatch };

/** `POST /hr/groups` or `PATCH /hr/groups/:id` (managers). */
export function useSaveHrGroup() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: SaveGroupInput) =>
      input.id === null
        ? api.post("/api/v1/hr/groups", { body: input.body, schema: HrGroup })
        : api.patch(`/api/v1/hr/groups/${input.id}`, { body: input.body, schema: HrGroup }),
    onSuccess: () => qc.invalidateQueries({ queryKey: hrKeys.groups }),
  });
}

export type SaveRouteInput = { id: null; body: HrPayRouteCreate } | { id: string; body: HrPayRoutePatch };

/** `POST /hr/pay-routes` or `PATCH /hr/pay-routes/:id` (managers); who operates a route may change with it. */
export function useSaveHrRoute() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: SaveRouteInput) =>
      input.id === null
        ? api.post("/api/v1/hr/pay-routes", { body: input.body, schema: HrPayRoute })
        : api.patch(`/api/v1/hr/pay-routes/${input.id}`, { body: input.body, schema: HrPayRoute }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: hrKeys.routes });
      void qc.invalidateQueries({ queryKey: hrKeys.access });
    },
  });
}

/** `PUT /hr/managers/:id` (admins, `rule.manage`): the API answers the new list. */
export function useAddHrManager() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (userId: string) => api.put(`/api/v1/hr/managers/${userId}`, { schema: HrManagers }),
    onSuccess: (managers) => qc.setQueryData(hrKeys.managers, managers),
  });
}

/** `DELETE /hr/managers/:id` (admins, `rule.manage`): only members an admin added; the API answers the new list. */
export function useRemoveHrManager() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (userId: string) => api.del(`/api/v1/hr/managers/${userId}`, { schema: HrManagers }),
    onSuccess: (managers) => qc.setQueryData(hrKeys.managers, managers),
  });
}

const HrPersonList = HrPerson.array();
const HrTermsList = HrTerms.array();

/** `GET /hr/people` (managers): every person, with or without a workspace account (D-02). */
export function useHrPeople(enabled = true) {
  return useQuery({
    queryKey: hrKeys.people,
    enabled,
    queryFn: ({ signal }) => api.get("/api/v1/hr/people", { schema: HrPersonList, signal }),
    retry: noRetryOn4xx,
  });
}

const termsQuery = (personId: string) => ({
  queryKey: hrKeys.terms(personId),
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    api.get(`/api/v1/hr/people/${personId}/terms`, { schema: HrTermsList, signal }),
  retry: noRetryOn4xx,
});

/** `GET /hr/people/:id/terms`: the whole append-only timeline, corrected rows included (D-03). */
export function useHrTerms(personId: string, enabled = true) {
  return useQuery({ ...termsQuery(personId), enabled });
}

/**
 * Every listed person's timeline, for the directory's "Current pay" and "Route" columns (`GET /hr/people` carries no
 * terms). Shares the person page's cache entries; the map holds `undefined` while a timeline loads.
 */
export function useHrPeopleTerms(personIds: readonly string[]): Map<string, HrTerms[] | undefined> {
  return useQueries({
    queries: personIds.map((id) => termsQuery(id)),
    combine: (results) => new Map(personIds.map((id, i) => [id, results[i]?.data])),
  });
}

/** `GET /hr/people/:id` (a manager, or the person's own member). */
export function useHrPerson(personId: string) {
  return useQuery({
    queryKey: hrKeys.person(personId),
    queryFn: ({ signal }) => api.get(`/api/v1/hr/people/${personId}`, { schema: HrPerson, signal }),
    retry: noRetryOn4xx,
  });
}

/** `GET /hr/people/:id/history`: confirmed months with their payouts, newest first. */
export function useHrHistory(personId: string, enabled = true) {
  return useQuery({
    queryKey: hrKeys.history(personId),
    enabled,
    queryFn: ({ signal }) => api.get(`/api/v1/hr/people/${personId}/history`, { schema: HrHistory, signal }),
    retry: noRetryOn4xx,
  });
}

/** `GET /hr/people/:id/log` (managers): the person's HR events, newest first. */
export function useHrLog(personId: string, enabled = true) {
  return useQuery({
    queryKey: hrKeys.log(personId),
    enabled,
    queryFn: ({ signal }) => api.get(`/api/v1/hr/people/${personId}/log`, { schema: HrLog, signal }),
    retry: noRetryOn4xx,
  });
}

const HrRaiseRuleList = HrRaiseRule.array();

/** `GET /hr/raise-rules?personId=`: the person's effective rules, their groups' included (PD-04). */
export function useHrRaiseRules(personId: string, enabled = true) {
  return useQuery({
    queryKey: hrKeys.raiseRules(personId),
    enabled,
    queryFn: ({ signal }) =>
      api.get(`/api/v1/hr/raise-rules?personId=${encodeURIComponent(personId)}`, {
        schema: HrRaiseRuleList,
        signal,
      }),
    retry: noRetryOn4xx,
  });
}

/** `POST /hr/people` (managers). */
export function useCreatePerson() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: HrPersonCreate) => api.post("/api/v1/hr/people", { body, schema: HrPerson }),
    onSuccess: () => qc.invalidateQueries({ queryKey: hrKeys.people }),
  });
}

/** `POST /hr/people/:id/terms` (managers): appends a row; nothing is edited in place (D-03, T-07.19-16-03). */
export function useAddTerms() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ personId, body }: { personId: string; body: HrTermsCreate }) =>
      api.post(`/api/v1/hr/people/${personId}/terms`, { body, schema: HrTerms }),
    onSuccess: () => qc.invalidateQueries({ queryKey: hrKeys.people }),
  });
}

const HrMonthList = HrMonthSummary.array();

/** `GET /hr/months` (managers): every built month, newest first, with its status (no person, PD-17). */
export function useHrMonths(enabled = true) {
  return useQuery({
    queryKey: hrKeys.months,
    enabled,
    queryFn: ({ signal }) => api.get("/api/v1/hr/months", { schema: HrMonthList, signal }),
    retry: noRetryOn4xx,
  });
}

/**
 * `GET /hr/months/:period` (managers): the stored month as the card shows it (404 `month_not_found` until built).
 * The build is a job (the API answers 202 before it ends), so the month is re-read every 3 s while the caller waits for
 * one (`poll`) and while the month is a draft (a build is queued for it).
 */
export function useHrMonth(period: string, { enabled = true, poll = false } = {}) {
  return useQuery({
    queryKey: hrKeys.month(period),
    enabled,
    queryFn: ({ signal }) => api.get(`/api/v1/hr/months/${period}`, { schema: HrMonthView, signal }),
    retry: noRetryOn4xx,
    refetchInterval: (q) => (poll || q.state.data?.status === "draft" ? 3000 : false),
  });
}

/** `POST /hr/months/build` (managers, PD-11): queues the one builder for the period; the month refreshes after. */
export function useBuildHrMonth() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (period: string) =>
      api.post("/api/v1/hr/months/build", { body: { period }, schema: HrBuildAccepted }),
    onSuccess: () => qc.invalidateQueries({ queryKey: hrKeys.months }),
  });
}

/** `GET /hr/months/:period/progress` (managers): per route, the funding apart from the payouts, with x of n paid. */
export function useHrMonthProgress(period: string, enabled = true) {
  return useQuery({
    queryKey: hrKeys.monthProgress(period),
    enabled,
    queryFn: ({ signal }) =>
      api.get(`/api/v1/hr/months/${period}/progress`, { schema: HrMonthProgress, signal }),
    retry: noRetryOn4xx,
    refetchInterval: 30_000,
  });
}

/**
 * `POST /hr/months/:id/reopen` (managers, D-38): only before any money moved (409 `month_has_payments` after). The month
 * goes back to draft and its rebuild is queued.
 */
export function useReopenHrMonth() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (monthId: string) =>
      api.post(`/api/v1/hr/months/${monthId}/reopen`, { schema: HrMonthReopened }),
    onSettled: () => qc.invalidateQueries({ queryKey: hrKeys.months }),
  });
}

/**
 * `POST /hr/fx/manual` (managers, D-07): a route's rate for a month with its https evidence; the API rebuilds the month
 * while it is open (`rebuildQueued`) or funds a confirmed month left waiting for its rate.
 */
export function useManualRate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: HrManualRateCreate) =>
      api.post("/api/v1/hr/fx/manual", { body, schema: HrManualRateResult }),
    onSuccess: () => qc.invalidateQueries({ queryKey: hrKeys.months }),
  });
}

/** `GET /hr/people/:id/inputs/:period`: the month's manual inputs (an empty set when none were entered). */
export function useHrInputs(personId: string, period: string, enabled = true) {
  return useQuery({
    queryKey: hrKeys.inputs(personId, period),
    enabled,
    queryFn: ({ signal }) =>
      api.get(`/api/v1/hr/people/${personId}/inputs/${period}`, { schema: HrMonthlyInputs, signal }),
    retry: noRetryOn4xx,
  });
}

/** `PUT /hr/people/:id/inputs/:period` (managers): replaces the month's inputs; 409 `month_closed` once confirmed. */
export function usePutHrInputs() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ personId, period, body }: { personId: string; period: string; body: HrInputsPut }) =>
      api.put(`/api/v1/hr/people/${personId}/inputs/${period}`, { body, schema: HrMonthlyInputs }),
    onSuccess: (saved) => {
      qc.setQueryData(hrKeys.inputs(saved.personId, saved.period), saved);
      void qc.invalidateQueries({ queryKey: hrKeys.log(saved.personId) });
    },
  });
}
