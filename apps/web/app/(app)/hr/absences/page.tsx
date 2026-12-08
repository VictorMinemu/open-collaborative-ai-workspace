import { Id, Period } from "@ocw/contracts";
import type { Metadata } from "next";
import { ManagerAbsences } from "@/components/hr/absence-requests";
import { TeamCalendar } from "@/components/hr/team-calendar";

export const metadata: Metadata = { title: "Absences" };

/**
 * HR › Absences (07.20-13; D-28, D-33, HRT-05, HRT-06): the time-off requests waiting for HR managers and, below, the
 * month team calendar. `?absence=<id>` (the managers' card link) marks that request; `?month=YYYY-MM&group=<id>`
 * choose the calendar's month and group. HR managers only; the API refuses everyone else.
 */
export default async function HrAbsencesPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const { absence, month, group } = await searchParams;
  const focus = Id.safeParse(absence);
  const period = Period.safeParse(month);
  const groupId = Id.safeParse(group);
  return (
    <ManagerAbsences focusId={focus.success ? focus.data : null}>
      <TeamCalendar
        month={period.success ? period.data : null}
        groupId={groupId.success ? groupId.data : null}
      />
    </ManagerAbsences>
  );
}
