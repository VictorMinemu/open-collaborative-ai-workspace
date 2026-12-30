"use client";

import { type AgentCardBrowserSignInLink, type BrowserSignInAnswer, BrowserSignInView } from "@ocw/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { api, errorMessage, isApiError } from "./api";
import { refreshCard } from "./card-queries";

/**
 * The sign-in step of a card (ADR-0152), for the person it asks only: what is asked now, never a value. It is read
 * apart from the card because every reader of the chat gets the card. An answer is one direct request whose body is in no
 * query, mutation, cache or retry; its reply says that the bot is reading what the page asks next.
 */
const keyOf = (messageId: string) => ["browser-signin", messageId] as const;
const path = (messageId: string) => `/api/v1/browser/sign-in-requests/${messageId}`;

export interface SignInStepState {
  view: BrowserSignInView | null;
  loading: boolean;
  answering: boolean;
  /** Why the last answer did not go in, in the platform's words. */
  error: string | null;
  answer(body: BrowserSignInAnswer): Promise<void>;
}

/**
 * What the card shows: the newer of what it read and the reply to the last answer (the event of that answer may still be
 * on its way, or already here). Only the reply says why an answer was not written, so the note stays with its step.
 */
export function shownStep(
  read: BrowserSignInView | null,
  answered: BrowserSignInView | null,
  stale = false,
): BrowserSignInView | null {
  if (!answered || !read) return answered ?? read;
  if (stale || answered.stepNo > read.stepNo) return answered;
  return answered.stepNo === read.stepNo ? { ...read, note: answered.note } : read;
}

/** Another device is answering, the bot is reading the page, or a phone approval moves on by itself: look again. */
const POLL_MS = 5_000;

export function useSignInStep(
  messageId: string,
  link: AgentCardBrowserSignInLink,
  enabled: boolean,
): SignInStepState {
  const qc = useQueryClient();
  const [answering, setAnswering] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const no = link.step?.no ?? 0;
  const query = useQuery({
    // The card's own step number: a new one is a new question, read once.
    queryKey: [...keyOf(messageId), no, link.status],
    queryFn: ({ signal }) => api.get(path(messageId), { schema: BrowserSignInView, signal }),
    enabled: enabled && !answering,
    staleTime: 0,
    gcTime: 0,
    retry: (count, err) => count < 2 && !(isApiError(err) && err.status >= 400 && err.status < 500),
    placeholderData: (previous) => previous,
    refetchInterval: ({ state }) =>
      state.data?.busy || ["approval", "none"].includes(state.data?.step?.kind ?? "") ? POLL_MS : false,
  });
  const [answered, setAnswered] = useState<BrowserSignInView | null>(null);
  const view = shownStep(query.data ?? null, answered, query.isPlaceholderData);

  const answer = useCallback(
    async (body: BrowserSignInAnswer) => {
      setAnswering(true);
      setError(null);
      try {
        const next = await api.post(path(messageId), { body, schema: BrowserSignInView });
        setAnswered(next);
        if (next.status !== "waiting") void refreshCard(qc, messageId);
      } catch (err) {
        setAnswered(null);
        setError(errorMessage(err));
        void refreshCard(qc, messageId);
      } finally {
        setAnswering(false);
        void qc.invalidateQueries({ queryKey: keyOf(messageId) });
      }
    },
    [messageId, qc],
  );
  // A failed answer says nothing about the step that came after it.
  const shown = view?.stepNo;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the step's number is what clears it.
  useEffect(() => setError(null), [shown]);
  return { view, loading: query.isPending && query.fetchStatus !== "idle", answering, error, answer };
}
