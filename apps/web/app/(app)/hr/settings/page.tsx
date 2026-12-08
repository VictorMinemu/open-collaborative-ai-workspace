import type { Metadata } from "next";
import { HrSettingsPanel } from "@/components/hr/hr-settings";

export const metadata: Metadata = { title: "HR settings" };

/** HR › Settings (07.19 D-04, D-25, D-29, D-37): HR managers only; the API decides every route. */
export default function HrSettingsPage() {
  return <HrSettingsPanel />;
}
