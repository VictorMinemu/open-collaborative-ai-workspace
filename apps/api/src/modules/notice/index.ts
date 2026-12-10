import type { ApiModule, App, Core } from "../../core";
import { registerNoticeJobs } from "./jobs";
import { registerNoticeRoutes } from "./routes";

export { clearAll, countUnseen, getNotice, listNotices, toNotice, updateState } from "./service";

/**
 * Notices (07.24, D-05 … D-09, ADR-0060; AGS2-02): per-person records, never chat messages, never in search, never
 * visible to admins. This module serves the owner's own notices (`/me/notices*`); every notice is written by the one
 * writer in lib/notices.ts (`core.notices`), in the producer's own transaction. A snoozed notice comes back through
 * the `notice.unsnooze` worker registered here (D-07).
 */
export function createNoticeModule(core: Core): ApiModule {
  return {
    name: "notice",
    register(app: App) {
      registerNoticeRoutes(app, core);
      registerNoticeJobs(core);
    },
  };
}
