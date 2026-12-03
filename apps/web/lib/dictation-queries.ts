"use client";

import {
  DictationResult,
  DictationSettings,
  MyDictation,
  type UpdateDictationSettingsRequest,
  type UpdateMyDictationPreferencesRequest,
} from "@ocw/contracts";
import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, isApiError } from "./api";

/**
 * 07.13.1.1.5 D-02, D-03, D-05 (ADR-0052): the member's dictation state, the one upload per recording and the admin's
 * settings. The API decides everything (grain, engine, caps); the browser only asks.
 */
export const dictationKeys = {
  mine: ["dictation", "me"] as const,
  settings: ["dictation", "settings"] as const,
};

function noRetryOn4xx(failureCount: number, err: unknown): boolean {
  if (isApiError(err) && err.status >= 400 && err.status < 500) return false;
  return failureCount < 1;
}

/** `GET /me/dictation`: available, language, today's seconds and the cap. */
export function useMyDictation(enabled: boolean) {
  return useQuery({
    queryKey: dictationKeys.mine,
    enabled,
    queryFn: ({ signal }) => api.get("/api/v1/me/dictation", { schema: MyDictation, signal }),
    retry: noRetryOn4xx,
    staleTime: 30_000,
  });
}

export interface TranscribeInput {
  blob: Blob;
  durationMs: number;
}

/** `POST /me/dictation?durationMs=…` with the recording as the raw body; the audio is sent once and kept nowhere. */
export function transcribeDictation({ blob, durationMs }: TranscribeInput, signal?: AbortSignal) {
  const ms = Math.max(1, Math.round(durationMs));
  return api.postRaw(`/api/v1/me/dictation?durationMs=${ms}`, {
    body: blob,
    contentType: blob.type || "audio/webm",
    schema: DictationResult,
    signal,
  });
}

/** The mutation's options; a settled call refreshes today's minutes (exported for the node tests). */
export function transcribeMutation(qc: QueryClient) {
  return {
    mutationFn: (input: TranscribeInput) => transcribeDictation(input),
    onSettled: () => qc.invalidateQueries({ queryKey: dictationKeys.mine }),
  };
}

export function useTranscribe() {
  const qc = useQueryClient();
  return useMutation(transcribeMutation(qc));
}

/** `PUT /me/dictation-preferences`: the member's language (null = the organization's default). */
export function useSaveDictationLanguage() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: UpdateMyDictationPreferencesRequest) =>
      api.put("/api/v1/me/dictation-preferences", { body, schema: MyDictation }),
    onSuccess: (mine) => {
      qc.setQueryData(dictationKeys.mine, mine);
    },
  });
}

/** `GET /dictation/settings` (admins, `provider.manage`). */
export function useDictationSettings(enabled = true) {
  return useQuery({
    queryKey: dictationKeys.settings,
    enabled,
    queryFn: ({ signal }) => api.get("/api/v1/dictation/settings", { schema: DictationSettings, signal }),
    retry: noRetryOn4xx,
  });
}

/** `PUT /dictation/settings`; every member's availability may change with it. */
export function useSaveDictationSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: UpdateDictationSettingsRequest) =>
      api.put("/api/v1/dictation/settings", { body, schema: DictationSettings }),
    onSuccess: (settings) => {
      qc.setQueryData(dictationKeys.settings, settings);
      void qc.invalidateQueries({ queryKey: dictationKeys.mine });
    },
  });
}
