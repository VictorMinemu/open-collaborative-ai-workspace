"use client";

import { MeResponse, type TourUpdate } from "@ocw/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { queryKeys } from "./queries";

/**
 * `PUT /api/v1/me/tour` (phase 35 D-11, UI-SPEC § 4.1): stores how the guided tour ended (`done` or `skipped`) and
 * writes the returned `/me` to its cache. A failed write is retried once and then dropped without a toast: the outcome
 * is a preference, not an action the person took.
 */
export function useSaveTour() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: TourUpdate) => api.put("/api/v1/me/tour", { body, schema: MeResponse }),
    onSuccess: (me) => qc.setQueryData(queryKeys.me, me),
    retry: 1,
  });
}
