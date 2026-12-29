import { type APIRequestContext, expect } from "@playwright/test";
import { MeResponse, type PersonTour, type TourState } from "../../packages/contracts/src/identity";
import { asSuperuser } from "./superuser";

/**
 * Phase 35 (D-08, D-11; POS-11): the guided tour's stored outcome, the one way specs read, set and reset it. The state
 * lives on the person's own `app.person_preferences` row per organization (35-01): `GET /api/v1/me` answers it as
 * `tour`, `PUT /api/v1/me/tour` stores `done` or `skipped`. Only the reset bypasses the API, through `asSuperuser`,
 * which refuses every database but the guarded e2e one.
 */

/** The caller's tour outcome in their organization, or null when they never finished or skipped it. */
export async function tourState(api: APIRequestContext): Promise<PersonTour | null> {
  const res = await api.get("/api/v1/me");
  expect(res.ok(), `GET /me: ${res.status()}`).toBe(true);
  return MeResponse.parse(await res.json()).tour ?? null;
}

/** Stores `state` as the caller's tour outcome (as the tour's own Done or Skip does). */
export async function markTour(api: APIRequestContext, state: TourState): Promise<PersonTour> {
  const res = await api.put("/api/v1/me/tour", { data: { state } });
  expect(res.ok(), `PUT /me/tour ${state}: ${res.status()}`).toBe(true);
  const tour = MeResponse.parse(await res.json()).tour;
  if (!tour) throw new Error(`PUT /me/tour ${state} answered no tour`);
  return tour;
}

/** Clears the tour outcome of `userId` in every organization, so the next sign-in reads `tour: null` again. */
export async function resetTour(userId: string): Promise<void> {
  await asSuperuser(
    "update app.person_preferences set tour_state = null, tour_at = null where user_id = $1",
    [userId],
  );
}
