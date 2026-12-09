import { type APIRequestContext, expect } from "@playwright/test";

/**
 * 07.13.1.1.3 (ADR-0050): from this release the New session dialog opens on a person's own start preference, and by
 * default that follows the last mode they chose (`rememberLastMode: true`). A spec that relies on the dialog opening on
 * Ask first (the `default` mode; 07.22 D-11 words) for a shared actor says so first: Ask first as the default,
 * remembering off. It calls `restoreStartMode` for the same actor when it is done (review IN-02), so every later spec,
 * and a spec run alone, sees the shipped defaults whatever ran before. (The last used mode itself is the API's alone:
 * sessions an actor starts still move it.)
 */
const PATH = "/api/v1/me/work-zone-preferences";

async function put(
  api: APIRequestContext,
  data: { defaultPermissionMode: "default"; rememberLastMode: boolean },
) {
  const res = await api.put(PATH, { data });
  expect(res.status(), `PUT /me/work-zone-preferences: ${await res.text()}`).toBe(200);
}

export async function opensOnAskFirst(api: APIRequestContext): Promise<void> {
  await put(api, { defaultPermissionMode: "default", rememberLastMode: false });
}

/**
 * The name from before 07.22's plain words, kept for the specs plan 33 still moves (headless server, session
 * visibility). New code uses `opensOnAskFirst`.
 */
export const opensOnSupervised = opensOnAskFirst;

/** The shipped defaults (`DEFAULT_WORK_ZONE_USER_PREFERENCES`): Ask first, remembering on. */
export async function restoreStartMode(api: APIRequestContext): Promise<void> {
  await put(api, { defaultPermissionMode: "default", rememberLastMode: true });
}
