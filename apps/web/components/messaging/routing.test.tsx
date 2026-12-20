import type { MessagingRule } from "@ocw/contracts";
import { expect, it } from "vitest";
import { first, second } from "./fixtures";
import { moveRule, priority, routeError } from "./routing";

const keyword: MessagingRule = {
  id: first,
  kind: "keyword",
  profileId: second,
  match: "Tickets",
  userId: null,
  priority: 1,
};
it("preserves precedence, detects normalized duplicates across menu and keyword, and rejects controls", () => {
  expect(
    ["pin", "owner", "keyword", "menu", "default"].map((k) => priority[k as MessagingRule["kind"]]),
  ).toEqual([1, 2, 3, 3, 4]);
  const check = (rules: MessagingRule[]) => routeError(rules, [second]);
  expect(check([keyword])).toBeNull();
  expect(check([keyword, { ...keyword, id: second, match: "  TICKETS " }])).toBeTruthy();
  expect(
    check([
      { ...keyword, match: "1" },
      { ...keyword, id: second, kind: "menu", match: "1" },
    ]),
  ).toBeTruthy();
  expect(check([{ ...keyword, kind: "default", match: "" }])).toBeNull();
  for (const match of ["", "BAJA", "Persona", "ALTA"]) expect(check([{ ...keyword, match }])).toBeTruthy();
  expect(routeError([keyword], [])).toBeTruthy();
  const rules = moveRule([keyword, { ...keyword, id: second, match: "Visits" }], 1, -1);
  expect(rules[0]?.id).toBe(second);
  expect(rules[0]?.priority).toBeLessThan(rules[1]?.priority ?? 0);
});

it("keeps all four visible ranks inside the reviewed routing list at either width", async () => {
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { RoutingPriority } = await import("./routing");
  const markup = renderToStaticMarkup(<RoutingPriority />);
  expect(markup).toContain('aria-label="Routing priority"');
  expect(markup.match(/<li\b/g)).toHaveLength(4);
  for (const rank of [1, 2, 3, 4]) expect(markup).toContain(`>${rank}</span>`);
  expect(markup.indexOf("Pinned contact")).toBeLessThan(markup.indexOf("Contact owner"));
  expect(markup.indexOf("Contact owner")).toBeLessThan(markup.indexOf("Exact keyword"));
  expect(markup.indexOf("Exact keyword")).toBeLessThan(markup.indexOf("Default"));
});
