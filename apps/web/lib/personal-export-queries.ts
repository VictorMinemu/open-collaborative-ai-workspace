"use client";
import {
  Id,
  type PersonalExportCategory,
  PersonalExportChoices,
  PersonalExportChoicesQuery,
  PersonalExportCurrent,
  PersonalExportRequest,
  PersonalExportSelection,
  PersonalExportStatus,
} from "@ocw/contracts";
import { privateRequest } from "./private-actions";

const base = "/api/v1/me/exports";
export const initialCategories = (): PersonalExportCategory[] => ["memory", "files", "tasks", "skills"];
export const categoryName: Record<PersonalExportCategory, string> = {
  memory: "Personal memory",
  files: "My files",
  tasks: "My tasks",
  skills: "My skills",
};
export type ExportChoices = NonNullable<PersonalExportRequest["selected"]>;
export function exportSelection(categories: PersonalExportCategory[], selected: ExportChoices | null) {
  const candidate = { categories, ...(selected ? { selected } : {}) };
  const valid = PersonalExportSelection.safeParse(candidate);
  return valid.success ? candidate : null;
}
export function requestKey() {
  return crypto.randomUUID();
}
export const currentExport = (signal: AbortSignal) =>
  privateRequest(base, PersonalExportCurrent, { method: "GET", signal });
export const prepareExport = (input: PersonalExportRequest, signal: AbortSignal) =>
  privateRequest(base, PersonalExportStatus, { body: PersonalExportRequest.parse(input), signal });
export const cancelExport = (id: string, signal: AbortSignal) =>
  privateRequest(`${base}/${Id.parse(id)}/cancel`, PersonalExportStatus, { body: {}, signal });
export async function chooseSources(
  category: PersonalExportCategory,
  cursor: string | null,
  signal: AbortSignal,
) {
  const input = PersonalExportChoicesQuery.parse({ category, ...(cursor ? { cursor } : {}) });
  const query = new URLSearchParams({
    category: input.category,
    ...(input.cursor ? { cursor: input.cursor } : {}),
  });
  return privateRequest(`${base}/choices?${query}`, PersonalExportChoices, { method: "GET", signal });
}
