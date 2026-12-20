import { inspectionBoardExample } from "../../packages/contracts/src/mini-app-examples";

type Participant = { userId: string; context: object; sessionId: string };

/** Never infer a second observer from another tab in the first member's context. */
export function distinctInspectionContexts(people: readonly Participant[], visitor: object) {
  if (
    people.length !== 4 ||
    people.some((p) => !p.userId || !p.sessionId || !p.context) ||
    new Set(people.map((p) => p.userId)).size !== 4 ||
    new Set(people.map((p) => p.sessionId)).size !== 4 ||
    new Set([visitor, ...people.map((p) => p.context)]).size !== 5
  )
    throw new Error("The inspection example needs four distinct members and a separate visitor.");
}
export const inspectionTemplate = {
  prefix: "VIS",
  namingRule: "{prefix}-{seq:0000} · {field:private_note}",
  fields: [
    { key: "site", label: "Site", type: "text", required: true },
    { key: "due", label: "Visit date", type: "date", required: true },
    { key: "report", label: "Pre-report", type: "text", required: false },
    { key: "priority", label: "Priority", type: "number", required: false },
    { key: "status", label: "Status", type: "select", options: ["Scheduled", "Complete"], required: false },
    { key: "private_note", label: "Internal note", type: "text", required: false },
  ],
  columns: [
    { name: "Planned", category: "backlog" },
    { name: "Complete", category: "done" },
    { name: "Dropped", category: "cancelled" },
  ],
};
export function inspectionRows(marker: string) {
  if (!marker) throw new Error("Missing hidden-field control");
  const base = { private_note: marker, priority: 2, status: "Scheduled" };
  return [
    { ...base, site: "North loading bay", due: "2026-12-10", report: "Walkway cleared" },
    { ...base, site: "East warehouse", due: "2026-12-31" },
    { ...base, site: "South workshop", due: "2027-01-01", report: "Visit confirmed" },
  ];
}
export function inspectionSource(channelId: string, templateId: string) {
  return inspectionBoardExample(channelId, templateId);
}
