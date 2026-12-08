import type { Metadata } from "next";
import { ImportWizard } from "@/components/hr/import-wizard";

export const metadata: Metadata = { title: "Import from Excel" };

/**
 * HR › People › Import from Excel (07.21-16, D-25, PD-12): upload a workbook, match its columns, choose who each name
 * is, read the preview the HR agent explains and confirm it once. HR managers only; every import route refuses others.
 */
export default function HrPeopleImportPage() {
  return <ImportWizard />;
}
