"use client";

import { type HrProfileError, HrProfileErrorCode, type HrProfilePut, HrProfileView } from "@ocw/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, isApiError } from "./api";
import { hrKeys, noRetryOn4xx } from "./hr-queries";

/**
 * 07.21-11 (D-21, D-22, D-28, PD-14): the hooks of a profile. The caller's own (`/hr/me/profile`) and a person's
 * (`/hr/people/:id/profile`, managers; plan 12) are separate keys under `hrKeys.all`, so a manager's cached view of
 * someone never answers for the viewer's own page (T-07.21-11-01). The API decides state, missing labels and validity;
 * the browser only shows them (T-07.21-11-02).
 */
export const hrProfileKeys = {
  all: [...hrKeys.all, "profile"] as const,
  mine: [...hrKeys.all, "profile", "me"] as const,
  person: (personId: string) => [...hrKeys.all, "profile", "person", personId] as const,
};

/** `GET /hr/me/profile`: the caller's own fields, values, state, pending summary and history (404 `no_record`). */
export function useMyProfile() {
  return useQuery({
    queryKey: hrProfileKeys.mine,
    queryFn: ({ signal }) => api.get("/api/v1/hr/me/profile", { schema: HrProfileView, signal }),
    retry: noRetryOn4xx,
  });
}

/** `GET /hr/people/:id/profile` (HR managers). */
export function usePersonProfile(personId: string, enabled = true) {
  return useQuery({
    queryKey: hrProfileKeys.person(personId),
    enabled,
    queryFn: ({ signal }) =>
      api.get(`/api/v1/hr/people/${encodeURIComponent(personId)}/profile`, { schema: HrProfileView, signal }),
    retry: noRetryOn4xx,
  });
}

/**
 * `PUT /hr/me/profile`: the whole set of values (an empty value removes it) and the version the form was loaded from
 * (`baseVersionId`; 409 `profile_changed` when someone saved since, review WR-04); the API answers the new view.
 */
export function useSaveMyProfile() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: HrProfilePut) => api.put("/api/v1/hr/me/profile", { body, schema: HrProfileView }),
    onSuccess: (saved) => {
      qc.setQueryData(hrProfileKeys.mine, saved);
      void qc.invalidateQueries({ queryKey: hrProfileKeys.all });
    },
  });
}

/** `PUT /hr/people/:id/profile` (HR managers; logged as `via manager`). */
export function useSavePersonProfile(personId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: HrProfilePut) =>
      api.put(`/api/v1/hr/people/${encodeURIComponent(personId)}/profile`, { body, schema: HrProfileView }),
    onSuccess: (saved) => {
      qc.setQueryData(hrProfileKeys.person(personId), saved);
      void qc.invalidateQueries({ queryKey: hrProfileKeys.all });
    },
  });
}

/** The field errors of a 400 `profile_invalid` (keys and codes only, never a value); empty for any other error. */
export function profileFieldErrors(err: unknown): HrProfileError[] {
  if (!isApiError(err, 400) || err.code !== "profile_invalid") return [];
  const list: unknown = (err.details as { errors?: unknown } | null)?.errors;
  if (!Array.isArray(list)) return [];
  const out: HrProfileError[] = [];
  for (const item of list.slice(0, 40)) {
    const key: unknown = (item as { key?: unknown } | null)?.key;
    const code = HrProfileErrorCode.safeParse((item as { code?: unknown } | null)?.code);
    if (typeof key === "string" && code.success) out.push({ key, code: code.data });
  }
  return out;
}
