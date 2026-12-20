"use client";
import { GrowthExampleSet, GrowthExamplesUpdate } from "@ocw/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { skillQueryKeys } from "./skills-queries";

/** A membership switch must not reuse the previous viewer's authorized data. */
export function useGrowthExamples(skillId: string, viewerKey: string) {
  const cache = useQueryClient();
  const key = [...skillQueryKeys.skill(skillId), "growth-examples", viewerKey] as const;
  const path = `/api/v1/skills/${encodeURIComponent(skillId)}/examples`;
  const query = useQuery({
    queryKey: key,
    gcTime: 0,
    retry: false,
    queryFn: ({ signal }) => api.get(path, { schema: GrowthExampleSet, signal }),
  });
  const save = useMutation({
    mutationFn: (update: GrowthExamplesUpdate) =>
      api.put(path, { body: GrowthExamplesUpdate.parse(update), schema: GrowthExampleSet }),
    onSuccess(saved) {
      cache.setQueryData(key, saved);
      void cache.invalidateQueries({ queryKey: [...skillQueryKeys.skill(skillId), "improvements"] });
    },
  });
  return { query, save };
}
