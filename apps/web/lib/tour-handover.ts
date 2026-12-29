"use client";

import type { OnboardingStatus } from "@ocw/contracts";
import { create } from "zustand";

/**
 * Phase 35 (D-11, UI-SPEC § 2.3, § 4.1): the stage hands the auto tour to the chat exactly once. The stage leaves it
 * when it observed `running → done` itself and the viewer has no stored tour; the chat takes it on its first paint for
 * the same viewer in the same conversation. It lives only in memory (the `composer-prefill.ts` pattern), never in a
 * URL or storage, so a reload or a past `done` row never starts the tour, and it expires after two minutes.
 */
export interface TourHandover {
  viewer: string;
  conversationId: string;
}

const TTL_MS = 120_000;

export const useTourHandover = create<{ pending: TourHandover | null }>(() => ({ pending: null }));

function drop(handover: TourHandover) {
  if (useTourHandover.getState().pending === handover) useTourHandover.setState({ pending: null });
}

/** Leaves the hand-over for the viewer's chat in `conversationId` (a later one replaces it). */
export function leaveTourHandover(handover: TourHandover): TourHandover {
  const pending = { viewer: handover.viewer, conversationId: handover.conversationId };
  useTourHandover.setState({ pending });
  setTimeout(() => drop(pending), TTL_MS);
  return pending;
}

/** Whether a hand-over was waiting for this viewer and conversation; a match is dropped, so it starts one tour. */
export function takeTourHandover({ viewer, conversationId }: TourHandover): boolean {
  const pending = useTourHandover.getState().pending;
  if (!pending || pending.viewer !== viewer || pending.conversationId !== conversationId) return false;
  drop(pending);
  return true;
}

/** The auto-start rule: a `running → done` the stage observed, and no stored tour (`me.tour` null, not unknown). */
export function shouldOfferTour({
  before,
  after,
  tour,
}: {
  before: OnboardingStatus | null | undefined;
  after: OnboardingStatus | null | undefined;
  tour: { readonly state: string } | null | undefined;
}): boolean {
  return before === "running" && after === "done" && tour === null;
}
