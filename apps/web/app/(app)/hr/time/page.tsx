import { HrTimeWeekQuery, Id } from "@ocw/contracts";
import type { Metadata } from "next";
import { TimeWeek } from "@/components/hr/time-week";

export const metadata: Metadata = { title: "Time" };

/**
 * HR › Time (07.20-16; D-33, HRT-06): the managers' team week. `?start=<Monday>&group=<id>&only=anomalies|missing`
 * choose the week and filters; `?person=<id>` (the month's time attention link) shows one person. HR managers only;
 * the API refuses everyone else.
 */
export default async function HrTimePage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const { start, group, only, person } = await searchParams;
  const startOk = HrTimeWeekQuery.shape.start.safeParse(start);
  const onlyOk = HrTimeWeekQuery.shape.only.safeParse(only);
  const groupId = Id.safeParse(group);
  const personId = Id.safeParse(person);
  return (
    <TimeWeek
      start={startOk.success ? (startOk.data ?? null) : null}
      groupId={groupId.success ? groupId.data : null}
      only={onlyOk.success ? (onlyOk.data ?? null) : null}
      personId={personId.success ? personId.data : null}
    />
  );
}
