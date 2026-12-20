import { z } from "zod";

export const HealthStatus = z.enum(["ok", "error"]);
export const HealthResponse = z.object({
  status: HealthStatus,
  version: z.string(),
  checks: z.object({ db: HealthStatus, redis: HealthStatus }),
  /**
   * Phase 07.25 (D-34): the separate origin of the HTML preview route (`OCW_FILE_PREVIEW_ORIGIN`, normalised to
   * `scheme://host[:port]`), or null on the default single-domain install. The desktop app learns it only here.
   */
  filePreviewOrigin: z.string().nullable(),
  appViewerOrigin: z.string().nullable().optional(),
});
export type HealthResponse = z.infer<typeof HealthResponse>;
