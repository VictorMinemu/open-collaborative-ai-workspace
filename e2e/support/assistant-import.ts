import { expect, type Page } from "@playwright/test";
import { IMPORT_REFUSAL_CODES, type ImportRefusalCode } from "../../packages/contracts/src/assistant-import";
import type { ExportFile } from "./zip-fixtures";

/**
 * 07.26-17 (D-14, D-15, D-42): the Import page as the journey specs (plans 36-39) drive it, through the UI-SPEC test ids
 * only (`import-file`, `import-preview`, `import-refused` with `data-code`). The archives come from ./zip-fixtures.ts
 * (built in memory). Specs import this file read-only.
 */

/** What the page settled on after an upload: the preview, or a refusal with its contracts code. */
export type ImportOutcome = { state: "preview" } | { state: "refused"; code: ImportRefusalCode };

/** Chooses `file` on the open Import page (the dropzone's hidden `import-file` input); the upload starts at once. */
export async function uploadExport(page: Page, file: ExportFile): Promise<void> {
  await page.getByTestId("import-file").setInputFiles(file);
}

/**
 * Waits (default 60 s: upload, the bounded parse job and the page's refresh) until the page shows the preview or a
 * refusal, and returns which; a refusal's `data-code` must be one of the contracts' `IMPORT_REFUSAL_CODES`.
 */
export async function waitForPreview(page: Page, opts: { timeout?: number } = {}): Promise<ImportOutcome> {
  const preview = page.getByTestId("import-preview");
  const refused = page.getByTestId("import-refused");
  await expect(preview.or(refused).first()).toBeVisible({ timeout: opts.timeout ?? 60_000 });
  if (await preview.isVisible()) return { state: "preview" };
  const code = await refused.getAttribute("data-code");
  expect(IMPORT_REFUSAL_CODES as readonly (string | null)[], `import-refused data-code ${code}`).toContain(
    code,
  );
  return { state: "refused", code: code as ImportRefusalCode };
}
