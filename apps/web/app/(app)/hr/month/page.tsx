import { Period } from "@ocw/contracts";
import type { Metadata } from "next";
import { MonthRun } from "@/components/hr/month-run";

export const metadata: Metadata = { title: "Month" };

/**
 * HR › Month (07.19-18; D-05, D-09, D-11, HRC-09): `/hr/month?period=YYYY-MM`. Without a valid period the tab opens the
 * newest built month, else the organization's current one. HR managers only; the API refuses everyone else.
 */
export default async function HrMonthPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const { period } = await searchParams;
  const valid = Period.safeParse(period);
  return (
    <MonthRun key={valid.success ? valid.data : "default"} period={valid.success ? valid.data : undefined} />
  );
}
