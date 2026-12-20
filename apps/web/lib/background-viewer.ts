"use client";
import type { MeResponse } from "@ocw/contracts";
import type { QueryClient } from "@tanstack/react-query";
import { queryKeys, signedInMe, useMe } from "./queries";

export function backgroundViewer(me?: MeResponse | null) {
  return me?.organization?.id && me.user.id ? `${me.organization.id}/${me.user.id}` : undefined;
}
export function useBackgroundViewer() {
  return backgroundViewer(signedInMe(useMe({ enabled: false })));
}
export function currentBackgroundViewer(qc: QueryClient) {
  const state = qc.getQueryState<MeResponse>(queryKeys.me);
  return state ? backgroundViewer(signedInMe(state)) : undefined;
}
