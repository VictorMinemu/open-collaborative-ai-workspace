import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { verifyPrivateAction } from "@/lib/private-actions";
import { PrivatePasswordField } from "./private-confirmation";

afterEach(() => vi.unstubAllGlobals());
it("starts empty and uses a dedicated password input without a retained value", () => {
  const html = renderToStaticMarkup(<PrivatePasswordField disabled={false} />);
  expect(html).toContain('type="password"');
  expect(html).toContain("Current password");
  expect(html).not.toContain("value=");
});
it("uses a single no-store request and refuses an expired confirmation", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValue(
      new Response(JSON.stringify({ proof: "x".repeat(43), expiresAt: new Date(0).toISOString() })),
    );
  vi.stubGlobal("fetch", fetch);
  await expect(
    verifyPrivateAction(
      { purpose: "key.create", targetId: null, revision: 0, selectionHash: "a".repeat(64) },
      "fixture-only",
      new AbortController().signal,
    ),
  ).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0]?.[0]).toMatch(/\/api\/v1\/me\/private-actions$/);
  expect(fetch.mock.calls[0]?.[1]).toMatchObject({
    method: "POST",
    redirect: "error",
    cache: "no-store",
    credentials: "include",
    referrerPolicy: "no-referrer",
  });
});
