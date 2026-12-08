import type { ReactNode } from "react";
import { MyHrNav } from "@/components/hr/my-hr-nav";

/** HR › My HR (07.20-11, D-33): Pay and My time under one sub-nav, shown only to people with an HR record. */
export default function HrMeLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <MyHrNav />
      {children}
    </>
  );
}
