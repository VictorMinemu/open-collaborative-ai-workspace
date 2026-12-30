"use client";
import { ChangeMyPulse, type MyPulse, MyPulseView } from "@ocw/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, isApiError } from "./api";
import { backgroundKey, guardedBackgroundRead } from "./background-keys";
import { currentBackgroundViewer, useBackgroundViewer } from "./background-viewer";

/** ADR-0198: the person's own Pulse. Null = it does not exist here: an older API, or an agent that is not theirs. */
const url = (agentId: string) => `/api/v1/background/${encodeURIComponent(agentId)}/pulse/mine`;

export function useMyPulse(agentId: string | null) {
  const viewer = useBackgroundViewer(),
    qc = useQueryClient();
  return useQuery({
    queryKey: backgroundKey(viewer, agentId ?? "", "my-pulse"),
    enabled: !!viewer && !!agentId,
    queryFn: async ({ signal }) => {
      const result = await guardedBackgroundRead(() =>
        api.get(url(agentId ?? ""), { schema: MyPulseView, signal }),
      );
      if (currentBackgroundViewer(qc) !== viewer) throw new Error("This item is unavailable.");
      return result;
    },
    staleTime: 60_000,
    retry: false,
  });
}

/** Whether the company has this Pulse. Until it is known, nothing of it is shown. */
export const hasMyPulse = (view: MyPulseView | null | undefined): view is MyPulseView =>
  !!view && view.missing !== "company_off";

export type PulsePress = ChangeMyPulse["change"];
export function useChangeMyPulse(agentId: string) {
  const viewer = useBackgroundViewer(),
    qc = useQueryClient();
  const queryKey = backgroundKey(viewer, agentId, "my-pulse");
  return useMutation({
    mutationFn: async ({ version, change }: { version: number; change: PulsePress }) => {
      const view = await api.put(url(agentId), {
        body: ChangeMyPulse.parse({ version, change }),
        schema: MyPulseView,
      });
      if (currentBackgroundViewer(qc) !== viewer) throw new Error("Unavailable");
      return view;
    },
    retry: false,
    onSuccess: (view) => qc.setQueryData(queryKey, view),
    // Somebody or something changed it meanwhile: show how it is now.
    onError: (e) => {
      if (isApiError(e)) void qc.invalidateQueries({ queryKey });
    },
  });
}

export function myPulseProblem(e: unknown): string {
  if (!isApiError(e)) return "Couldn’t save. Try again.";
  if (e.code === "pulse_changed") return "Pulse changed meanwhile. This is how it is now.";
  if (e.code === "matter_not_found") return "That matter was already closed.";
  if (e.code === "invalid_day") return "Choose a day after today, at most 90 days away.";
  if (e.code === "invalid_hours") return "Choose different start and end times.";
  return e.status === 404 ? "This Pulse is unavailable." : "Couldn’t save. Try again.";
}

const DAY_MS = 86_400_000;
/** `YYYY-MM-DD` in the plan's zone, `days` days from `now`. */
export function pulseDay(plan: MyPulse["plan"], now: Date, days: number): string {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: plan.timeZone }).format(now);
  return new Date(Date.parse(`${today}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}
