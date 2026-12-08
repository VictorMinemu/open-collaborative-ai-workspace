"use client";

import {
  HrImportApplied,
  type HrImportApplyRequest,
  type HrImportCreate,
  type HrImportDirectCreate,
  HrImportDiscarded,
  HrImportParsed,
  type HrImportPreviewRequest,
  HrImportPreviewResult,
  HrImportTemplate,
  type HrImportTemplateCreate,
} from "@ocw/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, errorMessage, isApiError } from "./api";
import { hrKeys, noRetryOn4xx } from "./hr-queries";

/**
 * 07.21-16 (D-25, D-42, PD-12, PD-14): the hooks of People › Import. The API parses the workbook, builds the preview,
 * hashes it and applies it; the browser only sends the file, the manager's mapping and explicit name choices, and
 * Confirm sends back the hash of the preview it showed (`previewHash`). Nothing is cached or persisted in the browser
 * except the templates list: the workbook bytes of a direct import live in the wizard's memory only.
 */

export const hrImportKeys = {
  templates: [...hrKeys.all, "import-templates"] as const,
};

const IMPORTS = "/api/v1/hr/imports";
const TEMPLATES = "/api/v1/hr/import-templates";
const TemplateList = HrImportTemplate.array();
const TemplateDeleted = HrImportTemplate.pick({ id: true });

/** `/api/v1/hr/imports/:id/<action>`. */
export function importPath(importId: string, action: "preview" | "apply" | "discard"): string {
  return `${IMPORTS}/${encodeURIComponent(importId)}/${action}`;
}

/** Base64 of a file's bytes, made in the browser for the direct path only (never stored anywhere). */
export async function fileToBase64(file: Blob): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export const FILE_TOO_LARGE_LINE = "This file is larger than 5 MB.";
export const PREVIEW_CHANGED_LINE = "Something changed since this preview. Make a new preview.";
export const OWN_RECORD_LINE = "You can't import your own pay; another HR manager has to.";
export const ALREADY_IMPORTED_LINE = "This file was already imported.";

const CODE_LINES: Readonly<Record<string, string>> = {
  not_xlsx: "This isn't an Excel workbook. Save it as .xlsx and try again.",
  bad_attachment: "This file can't be used. Upload it again.",
  busy: "The server is reading other files. Try again in a minute.",
  timeout: "Reading this file took too long. Try a smaller file.",
  file_required: "The file is no longer in this page. Start again and upload it.",
  file_changed: "The file is no longer in this page. Start again and upload it.",
  file_gone: "The uploaded file is no longer available. Start again and upload it.",
  unresolved_people: "Choose who every name is, then make a new preview.",
  preview_changed: PREVIEW_CHANGED_LINE,
  already_imported: ALREADY_IMPORTED_LINE,
  import_discarded: "This import was discarded. Upload the file again.",
  nothing_to_import: "There is nothing to import in this preview.",
  own_record: OWN_RECORD_LINE,
  preview_too_large: "This import is too large for one preview. Split the file and import each part.",
  template_exists: "A template with this name already exists.",
  too_many_templates: "There are too many templates. Delete one first.",
  manager_only: "Only HR managers can import.",
};

/** A refused import call in words (the API answers `{ error: { code } }`). */
export function importErrorText(err: unknown): string {
  if (isApiError(err) && err.code === "too_large") {
    return err.status === 413
      ? FILE_TOO_LARGE_LINE
      : "This file holds too much to read. Split it into smaller files.";
  }
  if (isApiError(err)) {
    const line = Object.hasOwn(CODE_LINES, err.code) ? CODE_LINES[err.code] : undefined;
    if (line) return line;
    if (err.status === 429) return "Too many tries. Wait a minute and try again.";
  }
  return errorMessage(err);
}

/** `POST /hr/imports { attachmentId }`: the manager's own upload in their DM with the HR agent. */
export function useCreateImport() {
  return useMutation({
    mutationFn: (attachmentId: string) =>
      api.post(IMPORTS, { body: { attachmentId } satisfies HrImportCreate, schema: HrImportParsed }),
  });
}

/** `POST /hr/imports/direct { fileBase64 }` (D-42): the HR agent's chat is refused, the file is read and not kept. */
export function useCreateDirectImport() {
  return useMutation({
    mutationFn: (fileBase64: string) =>
      api.post(`${IMPORTS}/direct`, {
        body: { fileBase64 } satisfies HrImportDirectCreate,
        schema: HrImportParsed,
      }),
  });
}

export interface PreviewVars {
  importId: string;
  body: HrImportPreviewRequest;
}

/** `POST /hr/imports/:id/preview`: the dry run, its hash and the HR agent's words. */
export function usePreviewImport() {
  return useMutation({
    mutationFn: ({ importId, body }: PreviewVars) =>
      api.post(importPath(importId, "preview"), { body, schema: HrImportPreviewResult }),
  });
}

export interface ApplyVars {
  importId: string;
  previewHash: string;
}

/** `POST /hr/imports/:id/apply { previewHash }`: Confirm, bound to exactly the preview the manager saw. */
export function useApplyImport() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ importId, previewHash }: ApplyVars) =>
      api.post(importPath(importId, "apply"), {
        body: { previewHash } satisfies HrImportApplyRequest,
        schema: HrImportApplied,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: hrKeys.people });
      void qc.invalidateQueries({ queryKey: hrKeys.months });
    },
  });
}

/** `POST /hr/imports/:id/discard`: the import ends and its stored workbook is deleted. */
export function useDiscardImport() {
  return useMutation({
    mutationFn: (importId: string) =>
      api.post(importPath(importId, "discard"), { schema: HrImportDiscarded }),
  });
}

/** `GET /hr/import-templates`: the organization's saved mappings. */
export function useImportTemplates(enabled = true) {
  return useQuery({
    queryKey: hrImportKeys.templates,
    enabled,
    queryFn: ({ signal }) => api.get(TEMPLATES, { schema: TemplateList, signal }),
    retry: noRetryOn4xx,
  });
}

/** `POST /hr/import-templates { name, mapping }`. */
export function useSaveImportTemplate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: HrImportTemplateCreate) => api.post(TEMPLATES, { body, schema: HrImportTemplate }),
    onSettled: () => void qc.invalidateQueries({ queryKey: hrImportKeys.templates }),
  });
}

/** `DELETE /hr/import-templates/:id`. */
export function useDeleteImportTemplate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      api.del(`${TEMPLATES}/${encodeURIComponent(id)}`, { schema: TemplateDeleted }),
    onSettled: () => void qc.invalidateQueries({ queryKey: hrImportKeys.templates }),
  });
}
