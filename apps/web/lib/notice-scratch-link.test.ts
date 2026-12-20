import { expect, it } from "vitest";
import { noticeHref } from "./notice-queries";

function expiryLink(sessionId: string) {
  return noticeHref({
    kind: "work_session.scratch_expiring",
    source: "system",
    link: { kind: "work_session", sessionId },
  });
}

it("opens Convert on the temporary session referenced by the expiry notice", () => {
  const id = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4b01";
  expect(expiryLink(id)).toBe(`/work-zone/${id}?convert=1`);
});

it("encodes the session as one path segment without changing the Convert query", () => {
  expect(expiryLink("a/b?c#d")).toBe("/work-zone/a%2Fb%3Fc%23d?convert=1");
});
