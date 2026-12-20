import { randomUUID } from "node:crypto";
import type { MiniAppSummary } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { MiniAppRows } from "./mini-app-list";

const item: MiniAppSummary = {
  scope: { appId: randomUUID(), releaseId: randomUUID(), generation: 2, digest: "a".repeat(64) },
  active: true,
  title: "Field planning",
  number: 2,
  audience: "team",
  kind: "page",
  canShare: false,
  canPublish: false,
  audienceRevision: 3,
};
it("filters only the returned list and never starts a live view or pre-authorizes a link", () => {
  const render = (q: string) =>
    renderToStaticMarkup(
      <MiniAppRows
        apps={[item, { ...item, scope: { ...item.scope, appId: randomUUID() }, title: "Another app" }]}
        filter={q}
      />,
    );
  expect(render("FIELD")).toContain("Field planning");
  expect(render("FIELD")).toContain("/mini-apps/" + item.scope.appId);
  expect(render("FIELD")).toContain("Open app");
  expect(render("FIELD")).toContain("Release 2");
  expect(render("FIELD")).not.toMatch(/Another app|iframe|handle|audienceRevision|Share app/);
  expect(render("Nothing")).toContain("No mini apps to show.");
  const inactive = renderToStaticMarkup(
    <MiniAppRows apps={[{ ...item, active: false, audience: "management", canPublish: true }]} filter="" />,
  );
  expect(inactive).toContain("Withdrawn");
  expect(inactive).not.toContain("Open app");
});
