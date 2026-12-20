"use client";
import {
  type CreateSignInProfile,
  EventTypes,
  type ReplaceSignInProfile,
  type ShareSignInProfile,
  SignInProfileSaved,
  SignInProfiles,
  topic,
} from "@ocw/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { privateRequest } from "./private-actions";
import { useMe } from "./queries";
import { useTopic } from "./realtime";

const root = "/api/v1/browser/sign-ins";
export const profileKeys = (org: string, user: string, session: string) =>
  ["keychain", "sign-ins", org, user, session] as const;
export function useSignInProfiles() {
  const me = useMe({ enabled: false }).data;
  const key = profileKeys(me?.organization.id ?? "", me?.user.id ?? "", me?.sessionId ?? "");
  const client = useQueryClient();
  const refresh = () => client.invalidateQueries({ queryKey: key });
  useTopic(me ? topic("user", me.user.id) : null, (frame) => {
    if (frame.op === "ev" && frame.type === EventTypes.signinProfileUpdated) void refresh();
  });
  const query = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => privateRequest(root, SignInProfiles, { method: "GET", signal }),
    enabled: !!me,
    staleTime: 0,
    gcTime: 0,
    retry: false,
    refetchOnReconnect: "always",
    refetchOnWindowFocus: "always",
  });
  return { query, identity: key.join("/"), refresh };
}

export type ProfileOperation =
  | { kind: "create"; input: CreateSignInProfile }
  | { kind: "replace"; id: string; input: ReplaceSignInProfile }
  | { kind: "share"; id: string; input: ShareSignInProfile }
  | { kind: "remove"; id: string; input: { expectedRevision: number } };

export async function submitProfile(op: ProfileOperation, proof: string, signal: AbortSignal) {
  const options = { body: op.input, proof, signal };
  switch (op.kind) {
    case "create":
      return privateRequest(root, SignInProfileSaved, options);
    case "replace":
      return privateRequest(`${root}/${op.id}`, SignInProfileSaved, { ...options, method: "PUT" });
    case "share":
    case "remove":
      return privateRequest(`${root}/${op.id}/${op.kind}`, SignInProfileSaved, options);
  }
}
