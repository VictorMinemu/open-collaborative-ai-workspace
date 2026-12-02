import type { APIRequestContext } from "@playwright/test";
import { describe, expect, it } from "vitest";
import { opensOnSupervised, restoreStartMode } from "./work-zone-preferences";

/**
 * Review IN-02 (07.13.1.1.3): a spec that needs a shared actor's New session dialog on Supervised puts the shipped
 * defaults back when it is done, so no other spec depends on whether it ran first.
 */

function fakeApi() {
  const puts: Array<{ url: string; data: unknown }> = [];
  const api = {
    put: async (url: string, opts: { data: unknown }) => {
      puts.push({ url, data: opts.data });
      return { status: () => 200, text: async () => "{}" };
    },
  } as unknown as APIRequestContext;
  return { api, puts };
}

describe("opensOnSupervised / restoreStartMode", () => {
  it("sets Supervised with remembering off, then restores the shipped defaults (Supervised, remembering on)", async () => {
    const { api, puts } = fakeApi();
    await opensOnSupervised(api);
    await restoreStartMode(api);
    expect(puts).toEqual([
      {
        url: "/api/v1/me/work-zone-preferences",
        data: { defaultPermissionMode: "default", rememberLastMode: false },
      },
      {
        url: "/api/v1/me/work-zone-preferences",
        data: { defaultPermissionMode: "default", rememberLastMode: true },
      },
    ]);
  });
});
