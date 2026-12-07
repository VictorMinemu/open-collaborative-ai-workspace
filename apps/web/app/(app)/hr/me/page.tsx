import type { Metadata } from "next";
import { MyHr } from "@/components/hr/my-hr";

export const metadata: Metadata = { title: "My HR" };

/** HR › My HR (07.19 D-01): every member's own record, terms and payments. */
export default function HrMePage() {
  return <MyHr />;
}
