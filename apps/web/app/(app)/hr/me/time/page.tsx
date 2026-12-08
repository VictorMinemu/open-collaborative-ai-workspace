import type { Metadata } from "next";
import { MyTime } from "@/components/hr/my-time";

export const metadata: Metadata = { title: "My time" };

/**
 * HR › My HR › My time (07.20-11; D-04, D-33, HRT-06): `/hr/me/time?fix=YYYY-MM-DD` opens "Fix a day" for that date
 * (the clock banner's link). The page only reads the parameter; `MyTime` checks it against the person's today.
 */
export default async function HrMyTimePage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const { fix } = await searchParams;
  return <MyTime {...(typeof fix === "string" ? { fix } : {})} />;
}
