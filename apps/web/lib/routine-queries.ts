"use client";
import { RoutineEnrollment, RoutineList, type RoutineTemplate, RoutineView } from "@ocw/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { automationKeys } from "./automation-queries";
import { currentBackgroundViewer, useBackgroundViewer } from "./background-viewer";
import { invalidateScheduled } from "./scheduled-queries";

export const routineKey = (agentId: string, viewer?: string) =>
  ["background", viewer, agentId, "routines"] as const;
const path = (agentId: string) => `/api/v1/background/${encodeURIComponent(agentId)}/routines`;

export function routineRequest(fields: Omit<RoutineEnrollment, "requestId">, previous?: RoutineEnrollment) {
  const normalized = RoutineEnrollment.parse({
    ...fields,
    requestId: previous?.requestId ?? crypto.randomUUID(),
  });
  if (previous && JSON.stringify(normalized) !== JSON.stringify(RoutineEnrollment.parse(previous)))
    normalized.requestId = crypto.randomUUID();
  return normalized;
}
export function routineProblem(status: number, code?: string) {
  if (status === 409) return "This changed while you were reviewing it.";
  if (status === 403 || status === 404) return "This item is unavailable.";
  if (code === "model_not_allowed") return "Choose an allowed model before creating the routine.";
  return status === 400
    ? "Check the instructions, model and schedule."
    : "Couldn’t save your routine. Your changes are here to retry.";
}
export function useRoutines(agentId: string) {
  const viewer = useBackgroundViewer();
  return useQuery({
    queryKey: routineKey(agentId, viewer),
    queryFn: ({ signal }) => api.get(path(agentId), { signal, schema: RoutineList }),
    enabled: !!viewer,
    refetchOnMount: "always",
    retry: false,
    gcTime: 0,
  });
}
export function useEnrollRoutine(agentId: string, template: RoutineTemplate) {
  const qc = useQueryClient(),
    viewer = useBackgroundViewer();
  return useMutation({
    mutationFn: (input: RoutineEnrollment) => {
      if (!viewer || currentBackgroundViewer(qc) !== viewer) throw new Error("Unavailable");
      return api.post(`${path(agentId)}/${template}`, {
        body: RoutineEnrollment.parse(input),
        schema: RoutineView,
      });
    },
    retry: false,
    onSuccess: ({ automation }) => {
      if (currentBackgroundViewer(qc) !== viewer) return;
      invalidateScheduled(qc, automation?.id);
      void qc.invalidateQueries({ queryKey: automationKeys.list("mine") });
      void qc.invalidateQueries({ queryKey: routineKey(agentId, viewer) });
    },
  });
}
