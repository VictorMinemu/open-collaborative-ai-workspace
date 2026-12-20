import { expect, it } from "vitest";
import { inspectionExample } from "./mini-app-examples";
import { checkedMiniAppView } from "./mini-app-view";

it("checks the full binding tree before accepting authored text, reads, hints or changes", () => {
  const { manifest } = inspectionExample;
  const root = { tag: "section", parent: null, alias: "visits" };
  const query = { tag: "ul", parent: 0, op: "query" };
  const item = { tag: "li", parent: 1 };
  const field = { tag: "span", parent: 2, op: "value", field: "site" };
  const tree = [root, query, item, field];
  expect(checkedMiniAppView(manifest, tree)).toEqual(tree);
  for (const bad of [
    { field: "hidden" },
    { field: "site.x" },
    { alias: "other" },
    { op: "eval" },
    { parent: 9 },
    { parent: 3 },
    { href: "bad" },
    { tag: "svg" },
    { op: "month" },
    { op: "delete" },
  ]) {
    expect(checkedMiniAppView(manifest, [root, query, item, { ...field, ...bad }])).toBeNull();
  }
  expect(
    checkedMiniAppView(manifest, [
      root,
      { tag: "section", parent: 0, alias: "notes" },
      { tag: "button", parent: 1, op: "create" },
    ]),
  ).toBeNull();
  expect(
    checkedMiniAppView(manifest, [
      root,
      { tag: "input", parent: 0, op: "input", field: "site", type: "text" },
    ]),
  ).toBeNull();
});
