import { Id } from "@ocw/contracts";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, authOf, type Core, tenant } from "../../core";
import { personTimeZone } from "../identity";
import { composeDigest } from "./digest";

/** Today's date (`YYYY-MM-DD`) in `timeZone`, UTC when the zone is unknown to this runtime (as the sweep does). */
function localDateIn(timeZone: string | null, now: Date): string {
  const format = (zone: string) =>
    new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(now);
  if (timeZone === null) return format("UTC");
  try {
    return format(timeZone);
  } catch {
    return format("UTC");
  }
}

/**
 * TEST-ONLY routes (registered only when `OCW_TEST_ROUTES` is on: by default only when NODE_ENV=test, and on the e2e
 * stack, which turns it on; refused in production, T-0724-29-E2, 07.24-42): let E2E specs (plan 42) see the daily
 * summary without waiting for the clock. Never mounted in production.
 *
 * `POST /test/notices/digest-now`: composes the caller's own summary now, for her local date (her zone, else UTC),
 * whatever the time and whether her summary is on: the same `composeDigest` the sweep runs, as her, so it gathers only
 * her quiet notices and is still once per local date (`{ noticeId: null }` when nothing was written).
 */
export function registerNoticeTestRoutes(app: App, core: Core): void {
  app.post(
    "/test/notices/digest-now",
    {
      config: { authz: "user" },
      onRequest: core.identity.requireUser,
      schema: { hide: true, tags: ["test"], response: { 200: z.object({ noticeId: Id.nullable() }) } },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        markDecided(req);
        const userId = authOf(req).userId;
        const localDate = localDateIn(await personTimeZone(tx, userId), new Date());
        const digest = await composeDigest(tx, core, { userId, localDate });
        return { noticeId: digest?.noticeId ?? null };
      }),
  );
}
