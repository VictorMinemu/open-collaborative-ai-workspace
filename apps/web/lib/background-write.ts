"use client";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef } from "react";
import { isApiError } from "./api";
import { backgroundKey } from "./background-keys";
import { currentBackgroundViewer, useBackgroundViewer } from "./background-viewer";

export function retryableRequest<T extends { requestId: string }>(input: T, previous?: T) {
  if (previous && JSON.stringify({ ...input, requestId: previous.requestId }) === JSON.stringify(previous))
    return previous;
  return input;
}

export function useBackgroundWrite<TInput, TResult extends { agentId: string }>(
  agentId: string,
  resource: Parameters<typeof backgroundKey>[2],
  execute: (input: TInput) => Promise<TResult>,
) {
  const viewer = useBackgroundViewer(),
    qc = useQueryClient();
  const live = () => !!viewer && currentBackgroundViewer(qc) === viewer;
  const mutex = useRef(false);
  const mutation = useMutation({
    mutationFn: async (input: TInput) => {
      if (!live() || mutex.current) throw new Error("Unavailable");
      mutex.current = true;
      try {
        const result = await execute(input);
        if (!live() || result.agentId !== agentId) throw new Error("Unavailable");
        return result;
      } finally {
        mutex.current = false;
      }
    },
    retry: false,
    gcTime: 0,
    onError: (e) => {
      if (live() && isApiError(e) && [401, 403, 404, 410].includes(e.status))
        void qc.invalidateQueries({ queryKey: backgroundKey(viewer, agentId, resource) });
    },
  });
  return {
    ...mutation,
    live,
    invalidate: () => {
      if (live()) void qc.invalidateQueries({ queryKey: backgroundKey(viewer, agentId, resource) });
    },
  };
}

export function changeProblem(status: number) {
  if (status === 409)
    return "This changed while you were reviewing it. Check the current version and review your changes again.";
  if ([401, 403, 404, 410].includes(status)) return "This item is unavailable.";
  if (status === 400) return "Check the fields and try again.";
  return "Couldn’t save. Your changes are here to retry.";
}
