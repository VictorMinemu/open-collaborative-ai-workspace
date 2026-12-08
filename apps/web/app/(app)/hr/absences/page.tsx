import { Id } from "@ocw/contracts";
import type { Metadata } from "next";
import { ManagerAbsences } from "@/components/hr/absence-requests";

export const metadata: Metadata = { title: "Absences" };

/**
 * HR › Absences (07.20-13; D-28, D-33, HRT-05, HRT-06): the time-off requests waiting for HR managers. The managers'
 * card links to `/hr/absences?absence=<id>`, which marks that request. HR managers only; the API refuses everyone else.
 */
export default async function HrAbsencesPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const { absence } = await searchParams;
  const focus = Id.safeParse(absence);
  return <ManagerAbsences focusId={focus.success ? focus.data : null} />;
}
