import { type MiniAppProjection, type MiniAppRow, MiniAppSnapshot } from "./mini-app-api";
import { contactExample, inspectionExample, sampleVisit } from "./mini-app-examples";
import type { MiniAppManifest, MiniAppValues } from "./mini-app-schema";
import type { MiniAppView } from "./mini-app-view";

// Compiled by compileMiniApp. viewer-assets.test.ts compares both complete trees with the compiler.
// No parser, candidate source or live lookup runs in the setup page.
const trees: [MiniAppView, MiniAppView] = [
  [
    { tag: "section", parent: null, alias: "visits" },
    { tag: "h1", parent: 0 },
    { tag: "#text", parent: 1, text: "Inspection visits" },
    { tag: "label", parent: 0 },
    { tag: "#text", parent: 3, text: "Month" },
    { tag: "input", parent: 3, field: "due", op: "month", type: "month" },
    { tag: "ul", parent: 0, op: "query" },
    { tag: "li", parent: 6 },
    { tag: "strong", parent: 7, field: "site", op: "value" },
    { tag: "span", parent: 7, field: "due", op: "value" },
    { tag: "span", parent: 7, field: "report", op: "missing" },
    { tag: "#text", parent: 10, text: "Pre-report missing" },
    { tag: "button", parent: 7, op: "select" },
    { tag: "#text", parent: 12, text: "View visit" },
    { tag: "section", parent: 0, op: "get" },
    { tag: "h2", parent: 14 },
    { tag: "#text", parent: 15, text: "Selected visit" },
    { tag: "span", parent: 14, field: "site", op: "value" },
    { tag: "label", parent: 14 },
    { tag: "#text", parent: 18, text: "Pre-report" },
    { tag: "input", parent: 18, field: "report", op: "input", type: "text" },
    { tag: "button", parent: 14, op: "update" },
    { tag: "#text", parent: 21, text: "Save pre-report" },
    { tag: "section", parent: null, alias: "notes" },
    { tag: "h2", parent: 23 },
    { tag: "#text", parent: 24, text: "Follow-ups" },
    { tag: "label", parent: 23 },
    { tag: "#text", parent: 26, text: "New follow-up" },
    { tag: "textarea", parent: 26, field: "note", op: "input" },
    { tag: "button", parent: 23, op: "create" },
    { tag: "#text", parent: 29, text: "Add note" },
    { tag: "ul", parent: 23, op: "query" },
    { tag: "li", parent: 31 },
    { tag: "span", parent: 32, field: "note", op: "value" },
    { tag: "label", parent: 32 },
    { tag: "#text", parent: 34, text: "Follow-up" },
    { tag: "textarea", parent: 34, field: "note", op: "input" },
    { tag: "button", parent: 32, op: "update" },
    { tag: "#text", parent: 37, text: "Save note" },
    { tag: "button", parent: 32, op: "delete" },
    { tag: "#text", parent: 39, text: "Delete note" },
  ],
  [
    { tag: "section", parent: null, alias: "contact" },
    { tag: "h1", parent: 0 },
    { tag: "#text", parent: 1, text: "Contact the team" },
    { tag: "label", parent: 0 },
    { tag: "#text", parent: 3, text: "What can we help with?" },
    { tag: "textarea", parent: 3, field: "message", op: "input" },
    { tag: "button", parent: 0, op: "create" },
    { tag: "#text", parent: 6, text: "Send message" },
  ],
];
const id = (n: number) => "adc0d54b-fafe-4462-8864-" + String(n).padStart(12, "0");
function row(n: number, values: MiniAppValues): MiniAppRow {
  return { id: id(n), version: 1, values, editable: true, own: true, untrusted: true };
}
export function sampleAppSnapshot(manifest: MiniAppManifest, view: MiniAppView): MiniAppSnapshot {
  const collections: MiniAppProjection[] = manifest.collections.map((c) => ({
    alias: c.alias,
    label: c.label,
    mode: c.mode,
    operations: c.operations,
    fields: c.fields.map(({ default: _, ...field }) => field),
  }));
  return MiniAppSnapshot.parse({
    scope: { appId: id(1), releaseId: id(2), generation: 1, digest: "0".repeat(64) },
    view,
    collections,
    pages: {},
  });
}
export function miniAppSample(which: 0 | 1): MiniAppSnapshot {
  const manifest = (which === 0 ? inspectionExample : contactExample).manifest;
  const sample = sampleAppSnapshot(manifest, trees[which]);
  if (which === 0) {
    sample.pages.visits = {
      kind: "page",
      rows: [
        row(3, { site: "Garden centre", due: "2026-12-12", status: "Scheduled" }),
        row(4, sampleVisit),
        row(5, { site: "Front office", due: "2027-01-04", report: "In progress", status: "Scheduled" }),
      ],
    };
    sample.pages.notes = {
      kind: "page",
      rows: [row(6, { note: "Ask the site manager for an updated floor plan." })],
    };
  }
  return sample;
}
