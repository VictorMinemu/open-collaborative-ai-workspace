import { expect, it } from "vitest";
import { noticeHref } from "./notice-queries";

it("opens the advanced Settings anchor without any request identifier", () => {
  expect(
    noticeHref({
      kind: "connections.advanced_requested",
      source: "system",
      link: { kind: "advanced_connections" },
    }),
  ).toBe("/settings/connections#advanced");
});
