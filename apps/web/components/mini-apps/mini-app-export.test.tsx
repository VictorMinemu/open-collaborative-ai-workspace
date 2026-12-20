import { inspectionExample, type MiniAppProjection } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ExportOptions, exportChoices } from "./mini-app-export";

const [visits, notes] = inspectionExample.manifest.collections;
const selected = { ...visits!, operations: ["get", "query", "export"] } satisfies MiniAppProjection;
it("offers only a currently exportable collection where the host and live projection agree", () => {
  const allowed = [{ id: visits!.id, alias: visits!.alias }];
  expect(exportChoices(allowed, [selected, notes!])).toEqual([{ id: visits!.id, source: selected }]);
  expect(exportChoices([], [selected])).toEqual([]);
  expect(exportChoices(allowed, [{ ...selected, operations: ["query"] }])).toEqual([]);
});
it("names every authorized field, the actual filter and the limits of revocation", () => {
  const html = renderToStaticMarkup(
    <ExportOptions
      source={selected}
      fields={["due"]}
      change={() => {}}
      month="2026-12"
      setMonth={() => {}}
    />,
  );
  for (const text of ["Site", "Visit date", "Pre-report", "Text: ", "2026-12", "downloaded file"])
    expect(html).toContain(text);
  expect(html).not.toMatch(/Follow-up|private_note|blob:|iframe/);
});
