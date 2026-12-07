import type { Metadata } from "next";
import { PersonPage } from "@/components/hr/person-page";

export const metadata: Metadata = { title: "Person" };

/**
 * `/hr/people/<personId>?tab=profile|terms|payments|log|inputs` (07.19 D-03, D-11, D-22): one person's record for HR
 * managers. The API decides who may read it; the tab only picks what is shown.
 */
export default async function HrPersonPage({
  params,
  searchParams,
}: {
  params: Promise<{ personId: string }>;
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const { personId } = await params;
  const { tab } = await searchParams;
  return <PersonPage key={personId} personId={personId} tab={typeof tab === "string" ? tab : undefined} />;
}
