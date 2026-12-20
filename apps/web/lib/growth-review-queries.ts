"use client";
import {
  EventTypes,
  GrowthDecision,
  GrowthImprovement,
  GrowthImprovementSummary,
  GrowthImprovements,
  topic,
} from "@ocw/contracts";
import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { useMe } from "./queries";
import { useTopic } from "./realtime";
import { skillQueryKeys } from "./skills-queries";

const base = (skillId: string) => `/api/v1/skills/${encodeURIComponent(skillId)}/improvements`;
export const growthReviewKey = (viewer: string, skillId: string, id?: string) =>
  [...skillQueryKeys.skill(skillId), "improvements", viewer, ...(id ? [id] : [])] as const;
const current = {
  gcTime: 0,
  retry: false,
  refetchOnMount: "always",
  refetchOnWindowFocus: "always",
  staleTime: 0,
} as const;

// BootstrapLive refreshes the skill prefix once for skill and review events.
// List and detail observers own just their viewer-specific key for other changes.
export function onGrowthReviewFrame(
  cache: QueryClient,
  queryKey: ReturnType<typeof growthReviewKey>,
  event: { op: string; type?: string },
) {
  if (event.op !== "ev") return;
  if (
    event.type === EventTypes.memberUpdated ||
    event.type === EventTypes.unitsUpdated ||
    event.type === EventTypes.permissionRulesUpdated ||
    event.type === EventTypes.conversationMemberRemoved
  ) {
    void cache.resetQueries({ queryKey, exact: true });
  }
  if (event.type === EventTypes.approvalRequestUpdated) {
    void cache.invalidateQueries({ queryKey, exact: true });
  }
}

function useReviewKey(skillId: string, id?: string) {
  const cache = useQueryClient();
  const me = useMe({ enabled: false }).data;
  const viewer = me ? `${me.organization.id}:${me.user.id}` : "";
  const queryKey = growthReviewKey(viewer, skillId, id);
  const refresh = (event: { op: string; type?: string }) => onGrowthReviewFrame(cache, queryKey, event);
  useTopic(me ? topic("user", me.user.id) : null, refresh);
  useTopic(me ? topic("org", me.organization.id) : null, refresh);
  return { viewer, queryKey };
}

export function useGrowthImprovements(skillId: string) {
  const { viewer, queryKey } = useReviewKey(skillId);
  return useQuery({
    ...current,
    enabled: !!skillId && !!viewer,
    queryKey,
    queryFn: ({ signal }) => api.get(base(skillId), { schema: GrowthImprovements, signal }),
  });
}

export function useGrowthImprovement(skillId: string, id: string) {
  const { viewer, queryKey } = useReviewKey(skillId, id);
  return useQuery({
    ...current,
    enabled: !!id && !!viewer && !!skillId,
    queryKey,
    queryFn: ({ signal }) =>
      api.get(`${base(skillId)}/${encodeURIComponent(id)}`, { schema: GrowthImprovement, signal }),
    refetchInterval: (query) => (query.state.data?.waiting ? 30000 : false),
  });
}

export function useGrowthDecision(skillId: string, id: string) {
  const cache = useQueryClient();
  return useMutation({
    gcTime: 0,
    retry: false,
    mutationFn: (decision: GrowthDecision) =>
      api.post(`${base(skillId)}/${encodeURIComponent(id)}/decision`, {
        body: GrowthDecision.parse(decision),
        schema: GrowthImprovementSummary,
      }),
    onSuccess: async () => {
      await cache.invalidateQueries({ queryKey: skillQueryKeys.skill(skillId) });
      void cache.invalidateQueries({ queryKey: ["memory-growth"] });
      void cache.invalidateQueries({ queryKey: ["approvals"] });
    },
  });
}
