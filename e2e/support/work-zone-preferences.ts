import { type APIRequestContext, expect } from "@playwright/test";

/**
 * 07.13.1.1.3 (ADR-0050): from this release the New session dialog opens on a person's own start preference, and by
 * default that follows the last mode they chose (`rememberLastMode: true`). A spec that relies on the dialog opening on
 * Supervised for a shared actor says so first: Supervised as the default, remembering off.
 */
export async function opensOnSupervised(api: APIRequestContext): Promise<void> {
  const res = await api.put("/api/v1/me/work-zone-preferences", {
    data: { defaultPermissionMode: "default", rememberLastMode: false },
  });
  expect(res.status(), `PUT /me/work-zone-preferences: ${await res.text()}`).toBe(200);
}
