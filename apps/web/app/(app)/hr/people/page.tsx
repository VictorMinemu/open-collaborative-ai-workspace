import type { Metadata } from "next";
import { PeopleDirectory } from "@/components/hr/people-directory";

export const metadata: Metadata = { title: "People" };

/** HR › People (07.19 D-02, D-11): HR managers only; `GET /hr/people` refuses everyone else. */
export default function HrPeoplePage() {
  return <PeopleDirectory />;
}
