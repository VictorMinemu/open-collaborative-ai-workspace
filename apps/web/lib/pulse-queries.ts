"use client";
import {
  PULSE_DEFAULTS,
  PulseConfirmation,
  PulsePreview,
  PulseReview,
  type PulseSettings,
  PulseView,
  parsePulseUsd,
} from "@ocw/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { useBackgroundRead } from "./background-keys";
import { currentBackgroundViewer, useBackgroundViewer } from "./background-viewer";
import { changeProblem, retryableRequest, useBackgroundWrite } from "./background-write";

const url = (id: string) => `/api/v1/background/${encodeURIComponent(id)}/pulse`;
export const usePulse = (agentId: string) =>
  useBackgroundRead(agentId, "pulse", null, url(agentId), PulseView);
export function pulseInput(micros: number) {
  const text = String(micros).padStart(7, "0");
  const decimal = text.slice(-6).replace(/0+$/u, "");
  return text.slice(0, -6) + (decimal ? `.${decimal}` : "");
}
export function pulseDraft(settings: PulseSettings, limit: string, view: PulseView, confirmed: boolean) {
  if (!confirmed) return null;
  const result = PulseReview.safeParse({
    expectedVersion: view.version,
    expectedLimitVersion: view.limitVersion,
    settings: {
      ...settings,
      days: [...settings.days].sort((a, b) => a - b),
      dailyMicros: parsePulseUsd(limit),
    },
  });
  return result.success ? result.data : null;
}
/** One tap: the last hours, else the usual ones. Null when it could spend, which is reviewed first. */
export function usualPulse(view: PulseView, timeZone: string): PulseReview | null {
  if (view.balance.dailyMicros > 0) return null;
  const settings = view.settings ?? { ...PULSE_DEFAULTS, timeZone };
  return pulseDraft(settings, "0", view, true);
}
export function pulseConfirm(preview: PulsePreview, draft: PulseReview, previous?: PulseConfirmation) {
  const { settings, expectedVersion, expectedLimitVersion, actionHash } = PulsePreview.parse(preview);
  const reviewed = PulseReview.parse({ settings, expectedVersion, expectedLimitVersion });
  if (JSON.stringify(reviewed) !== JSON.stringify(PulseReview.parse(draft)))
    throw new Error("Review changed");
  return retryableRequest(
    PulseConfirmation.parse({ ...reviewed, action: "enable", actionHash, requestId: crypto.randomUUID() }),
    previous,
  );
}
export function disablePulse(view: PulseView, previous?: PulseConfirmation) {
  if (!view.enabled) throw new Error("Already off");
  return retryableRequest(
    PulseConfirmation.parse({
      action: "disable",
      expectedVersion: view.version,
      requestId: crypto.randomUUID(),
    }),
    previous,
  );
}
export function usePulsePreview(agentId: string) {
  const viewer = useBackgroundViewer(),
    qc = useQueryClient();
  return useMutation({
    mutationFn: async (input: PulseReview) => {
      if (!viewer || viewer !== currentBackgroundViewer(qc)) throw new Error("Unavailable");
      const result = await api.post(`${url(agentId)}/preview`, {
        schema: PulsePreview,
        body: PulseReview.parse(input),
      });
      if (viewer !== currentBackgroundViewer(qc)) throw new Error("Unavailable");
      return result;
    },
    retry: false,
    gcTime: 0,
  });
}
export function useChangePulse(agentId: string) {
  const qc = useQueryClient(),
    viewer = useBackgroundViewer();
  const mutation = useBackgroundWrite(agentId, "pulse", async (input: PulseConfirmation) => {
    const view = await api.put(url(agentId), { body: PulseConfirmation.parse(input), schema: PulseView });
    return { agentId, view };
  });
  return {
    ...mutation,
    refreshAll: () => {
      if (mutation.live())
        void qc.invalidateQueries({
          predicate: (q) =>
            q.queryKey[0] === "background" && q.queryKey[1] === viewer && q.queryKey[3] === "pulse",
        });
    },
  };
}
export function pulseProblem(status: number, code?: string) {
  if (code === "pulse_balance") return "The limit cannot be lower than today’s charges and holds.";
  return status === 409
    ? "The pulse or shared limit changed. Review the current settings again."
    : changeProblem(status);
}
