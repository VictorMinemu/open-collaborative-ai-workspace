import {
  type PersonMessagesPolicy,
  type PersonTrustEntry,
  PersonTrustEntry as PersonTrustEntrySchema,
  type PersonTrustLevel,
  PersonTrustList,
} from "@ocw/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, isApiError } from "@/lib/api";

/** What the signed-in person lets their agent do with each colleague's requests (ADR-0151). Only they can read it. */
export const personTrustKey = ["person-trust"] as const;

export function usePersonTrust() {
  return useQuery({
    queryKey: personTrustKey,
    queryFn: ({ signal }) => api.get("/api/v1/person-trust", { schema: PersonTrustList, signal }),
    retry: (count, err) => !(isApiError(err) && err.status >= 400 && err.status < 500) && count < 1,
    // It also changes from the chat and from a card.
    staleTime: 0,
  });
}

/** The list with one person's saved level in it, in the list's order. */
export function withTrust(list: PersonTrustList, entry: PersonTrustEntry): PersonTrustList {
  const people = [...list.people.filter((p) => p.userId !== entry.userId), entry].sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  return { ...list, people };
}

export function useSetPersonTrust() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ userId, level }: { userId: string; level: PersonTrustLevel }) =>
      api.put(`/api/v1/person-trust/${userId}`, { body: { level }, schema: PersonTrustEntrySchema }),
    onSuccess: (entry) =>
      qc.setQueryData<PersonTrustList>(personTrustKey, (prev) => (prev ? withTrust(prev, entry) : prev)),
    onError: () => qc.invalidateQueries({ queryKey: personTrustKey }),
  });
}

export const TRUST_LEVELS: ReadonlyArray<{ value: PersonTrustLevel; label: string; hint: string }> = [
  { value: "always", label: "Go ahead", hint: "Your agent starts as soon as it arrives and answers." },
  { value: "ask", label: "Ask me", hint: "You decide each time." },
  { value: "notify", label: "Just tell me", hint: "You see it. Your agent does nothing." },
];

/** What the organization's limit means for the person, or null while nothing is limited. */
export function organizationLimitLine(maximum: PersonMessagesPolicy): string | null {
  switch (maximum) {
    case "always":
      return null;
    case "ask":
      return "Your organization asks that you decide each request, so “Go ahead” is not available.";
    case "notify":
      return "Your organization only lets agents show you these messages. You answer them yourself.";
    case "off":
      return "Your organization turned off messages between people through their agents.";
  }
}
