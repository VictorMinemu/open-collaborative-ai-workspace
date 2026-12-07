"use client";

import { HrAccess, HrMe, HrSettings, type HrSettingsPatch, type HrSetupRequest } from "@ocw/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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
