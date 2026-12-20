import type { MiniAppCollection, MiniAppManifest, MiniAppValues } from "./mini-app-schema";

type Example = { manifest: MiniAppManifest; source: string };
export const sampleVisit: MiniAppValues = {
  site: "West annex",
  due: "2026-12-19",
  report: "Draft",
  status: "Scheduled",
  priority: 2,
};
const visits: MiniAppCollection = {
  id: "b51dd57b-7e0e-44f7-b38f-000000000001",
  alias: "visits",
  label: "Inspections",
  mode: "shared",
  source: { kind: "documents", publicFields: ["site", "due", "status"] },
  fields: [
    { id: "site", type: "text", label: "Site", required: true, writable: true, maxLength: 200 },
    { id: "due", type: "date", label: "Visit date", required: true, writable: true },
    { id: "report", type: "text", label: "Pre-report", required: false, writable: true, maxLength: 500 },
    {
      id: "priority",
      type: "number",
      label: "Priority",
      required: false,
      writable: true,
      min: 0,
      max: 10,
      precision: 0,
    },
    {
      id: "status",
      type: "choice",
      label: "Status",
      choices: ["Scheduled", "Complete"],
      required: false,
      writable: true,
    },
  ],
  operations: ["query", "get", "count", "subscribe", "export", "create", "update", "delete"],
};
const notes: MiniAppCollection = {
  id: "b51dd57b-7e0e-44f7-b38f-000000000002",
  alias: "notes",
  label: "Follow-ups",
  mode: "edit_own",
  source: { kind: "documents", publicFields: [] },
  fields: [{ id: "note", label: "Follow-up", type: "text", required: true, writable: true, maxLength: 500 }],
  operations: ["query", "subscribe", "create", "update", "delete", "export"],
};
export const inspectionExample: Example = {
  manifest: { abi: 1, title: "Inspection planner", kind: "page", collections: [visits, notes] },
  source: `<section data-source="visits"><h1>Inspection visits</h1>
<label>Month<input type="month" data-op="month" data-field="due"></label>
<ul data-op="query"><li><strong data-op="value" data-field="site"></strong>
<span data-op="value" data-field="due"></span>
<span data-op="missing" data-field="report">Pre-report missing</span>
<button data-op="select">View visit</button></li></ul>
<section data-op="get"><h2>Selected visit</h2><span data-op="value" data-field="site"></span>
<label>Pre-report<input type="text" data-op="input" data-field="report"></label>
<button data-op="update">Save pre-report</button></section></section>
<section data-source="notes"><h2>Follow-ups</h2>
<label>New follow-up<textarea data-op="input" data-field="note"></textarea></label><button data-op="create">Add note</button>
<ul data-op="query"><li><span data-op="value" data-field="note"></span>
<label>Follow-up<textarea data-op="input" data-field="note"></textarea></label>
<button data-op="update">Save note</button><button data-op="delete">Delete note</button></li></ul></section>`,
};

export function inspectionBoardExample(channelId: string, templateId: string | null): Example {
  return {
    ...inspectionExample,
    manifest: {
      ...inspectionExample.manifest,
      collections: [
        {
          ...visits,
          source: { kind: "board", channelId, templateId },
          operations: ["query", "get", "update", "subscribe", "export"],
        },
        notes,
      ],
    },
  };
}
export const contactExample: Example = {
  manifest: {
    abi: 1,
    title: "Contact the team",
    kind: "form",
    collections: [
      {
        id: "b51dd57b-7e0e-44f7-b38f-000000000003",
        alias: "contact",
        label: "Contact requests",
        mode: "shared",
        source: { kind: "submissions" },
        fields: [
          { id: "message", type: "text", label: "Message", maxLength: 500, required: true, writable: true },
        ],
        operations: ["create", "query", "get", "count"],
      },
    ],
  },
  source: `<section data-source="contact"><h1>Contact the team</h1><label>What can we help with?<textarea data-op="input" data-field="message"></textarea></label><button data-op="create">Send message</button></section>`,
};
export const miniAppExamples: Example[] = [
  inspectionExample,
  contactExample,
  {
    manifest: { abi: 1, title: "Question", kind: "widget", collections: [] },
    source:
      "<section><h2>Is the visit confirmed?</h2><p>Check with the site manager before arrival.</p></section>",
  },
];
