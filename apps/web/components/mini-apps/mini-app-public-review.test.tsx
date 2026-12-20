import { contactExample, inspectionExample, MiniAppPublicProjection } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { MiniAppPublicReview } from "./mini-app-public-review";

const base = { title: "Schedule", destination: "Contact requests", expiresAt: "2026-12-20T00:00:00.000Z" };
it("shows the exact approved read cells as inert text with audience, release, date and limits", () => {
  const site = inspectionExample.manifest.collections[0]!.fields.find((f) => f.id === "site")!;
  const projection = MiniAppPublicProjection.parse({
    ...base,
    mode: "read",
    fields: [{ ...site, writable: false }],
    rows: [{ site: "<b>East</b>" }],
  });
  const html = renderToStaticMarkup(<MiniAppPublicReview projection={projection} releaseNumber={4} />);
  for (const text of [
    "Read-only page",
    "Release 4",
    "Anyone with the link",
    "Contact requests",
    site.label,
    "&lt;b&gt;East&lt;/b&gt;",
    "2026",
    "does not update",
    "downloaded",
  ]) {
    expect(html).toContain(text);
  }
  expect(html).not.toMatch(/<b>East|<iframe|<button|<input|Pre-report|Default|Copy link|Follow-ups/);
});
it("names the submit-only destination and untrusted content without a prior answer or an editable control", () => {
  const projection = MiniAppPublicProjection.parse({
    ...base,
    mode: "submit",
    fields: contactExample.manifest.collections[0]!.fields,
  });
  const html = renderToStaticMarkup(<MiniAppPublicReview projection={projection} releaseNumber={2} />);
  for (const text of [
    "Submit-only form",
    "Contact requests",
    "Message",
    "Required",
    "untrusted",
    "cannot view answers",
  ]) {
    expect(html).toContain(text);
  }
  expect(html).not.toMatch(/<button|<textarea|<input|Read-only page|Copy link/);
});
