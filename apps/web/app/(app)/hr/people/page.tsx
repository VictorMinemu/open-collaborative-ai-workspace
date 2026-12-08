import type { Metadata } from "next";
import { ImportFromExcelLink } from "@/components/hr/import-wizard";
import { PeopleDirectory } from "@/components/hr/people-directory";

export const metadata: Metadata = { title: "People" };

/**
 * HR › People (07.19 D-02, D-11): HR managers only; `GET /hr/people` refuses everyone else. 07.21-16 (D-25): managers
 * also get "Import from Excel", the history import wizard.
 */
export default function HrPeoplePage() {
  return (
    <div className="grid gap-3">
      <ImportFromExcelLink>Import from Excel</ImportFromExcelLink>
      <PeopleDirectory />
    </div>
  );
}
