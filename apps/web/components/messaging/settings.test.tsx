import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { SETTINGS_SECTIONS } from "@/components/settings/settings-nav";
import { ApiRequestError } from "@/lib/api";
import { canOpen, Failure, reasonFor, viewerKey } from "./private";
import { MessagingSettings } from "./settings";

it("gates navigation, load and deep link independently of inbox rights", () => {
  expect(SETTINGS_SECTIONS.find((s) => s.href === "/settings/messaging")?.permission).toBe(
    "messaging.manage",
  );
  const access = { manage: false, assign: true, read: true, reply: true };
  expect(canOpen(access, "settings")).toBe(false);
  expect(canOpen({ ...access, manage: true }, "settings")).toBe(true);
  expect(typeof MessagingSettings).toBe("function");
  expect(viewerKey("one", "a", "s")).not.toBe(viewerKey("two", "a", "s"));
  expect(viewerKey("one", "a", "s")).not.toBe(viewerKey("one", "a", "other"));
});
it("distinguishes authority loss from an empty response and never renders raw errors", () => {
  for (const [status, expected] of [
    [403, "You no longer have access"],
    [409, "Another operator changed this account"],
    [503, "Try again"],
  ] as const) {
    const markup = renderToStaticMarkup(
      <Failure issue={reasonFor(new ApiRequestError(status, "fake", "UNSAFE_PAYLOAD"))} retry={() => {}} />,
    );
    expect(markup).toContain(expected);
    expect(markup).not.toContain("UNSAFE_PAYLOAD");
    expect(markup).toMatch(/role="alert"><span[^>]*class="[^"]*items-start[^"]*"><svg/);
  }
});
