"use client";

import { type HrInviteRequest, HrOnboardingView, Ok } from "@ocw/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { hrKeys, noRetryOn4xx } from "./hr-queries";

/**
 * 07.21-12 (D-20, D-28, D-43, PD-05, PD-14): a person's onboarding on their page (managers). The key nests under
 * `hrKeys.person(id)`, so the directory's and the person's invalidations refresh it too. The view carries the invitation
 * link while it is pending: never cached by the browser (`no-store` from the API) and never copied into a chat.
 */
export const hrOnboardingKeys = {
  person: (personId: string) => [...hrKeys.person(personId), "onboarding"] as const,
};

const path = (personId: string) => `/api/v1/hr/people/${encodeURIComponent(personId)}`;

/** `GET /hr/people/:id/onboarding` (HR managers). */
export function usePersonOnboarding(personId: string, enabled = true) {
  return useQuery({
    queryKey: hrOnboardingKeys.person(personId),
    enabled,
    queryFn: ({ signal }) => api.get(`${path(personId)}/onboarding`, { schema: HrOnboardingView, signal }),
    retry: noRetryOn4xx,
  });
}

/** `POST /hr/people/:id/invite`: Invite with an email, or Resend (no email) the stored invitation; answers the view. */
export function useInvitePerson(personId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: HrInviteRequest) =>
      api.post(`${path(personId)}/invite`, { body, schema: HrOnboardingView }),
    onSuccess: (view) => {
      qc.setQueryData(hrOnboardingKeys.person(personId), view);
      void qc.invalidateQueries({ queryKey: hrKeys.people });
    },
  });
}

/** `POST /hr/people/:id/invite/email`: the server emails the link to the invitation's own address (SMTP only). */
export function useEmailInvite(personId: string) {
  return useMutation({
    mutationFn: () => api.post(`${path(personId)}/invite/email`, { body: {}, schema: Ok }),
  });
}
