import { isolatedAppOrigin } from "@ocw/contracts";

/** Server runtime only. Production builds used by the local harness keep the harness's exact loopback pair. */
export function configuredAppViewer(): string | null {
  const api = process.env.OCW_PUBLIC_API_URL ?? "http://localhost:4000";
  const web = process.env.OCW_PUBLIC_WEB_URL ?? "http://localhost:3000";
  const isolated = Boolean(
    process.env.OCW_E2E_ENV_FILE &&
      process.env.COMPOSE_PROJECT_NAME &&
      process.env.OCW_E2E_API_URL === api &&
      process.env.OCW_E2E_BASE_URL === web &&
      api === `http://127.0.0.1:${process.env.OCW_E2E_API_PORT}` &&
      web === `http://127.0.0.1:${process.env.OCW_E2E_WEB_PORT}`,
  );
  return isolatedAppOrigin(
    process.env.OCW_APP_VIEWER_ORIGIN,
    [
      api,
      web,
      process.env.OCW_FILE_PREVIEW_ORIGIN,
      process.env.OCW_S3_PUBLIC_URL,
      process.env.OCW_APP_PUBLIC_ORIGIN,
      ...(process.env.OCW_TRUSTED_ORIGINS ?? "").split(",").map((v) => v.trim()),
    ],
    isolated || process.env.NODE_ENV !== "production",
  );
}
