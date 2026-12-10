import type { ApiModule, App, Core } from "../../core";
import { registerNoticeJobs } from "./jobs";
import { registerNoticeRoutes } from "./routes";
import { registerNoticeTestRoutes } from "./test-routes";

export { clearAll, countUnseen, getNotice, listNotices, toNotice, updateState } from "./service";

/**
 * Notices (07.24, D-05 … D-09, ADR-0060; AGS2-02): per-person records, never chat messages, never in search, never
 * visible to admins. This module serves the owner's own notices (`/me/notices*`); every notice is written by the one
 * writer in lib/notices.ts (`core.notices`), in the producer's own transaction. A snoozed notice comes back through
 * the `notice.unsnooze` worker registered here (D-07); the daily summary and the purge of old done notices run from
 * the `notice.digest` and `notice.purge` crons (D-08, D-33).
 */
export function createNoticeModule(core: Core): ApiModule {
  return {
    name: "notice",
    register(app: App) {
      registerNoticeRoutes(app, core);
      registerNoticeJobs(core);
      // TEST-ONLY (T-0724-29-E2): mounted only where OCW_TEST_ROUTES is on (by default only under NODE_ENV=test; the e2e
      // stack's development process turns it on; refused in production, 07.24-40/42).
      if (core.env.OCW_TEST_ROUTES === "on") registerNoticeTestRoutes(app, core);
    },
  };
}
