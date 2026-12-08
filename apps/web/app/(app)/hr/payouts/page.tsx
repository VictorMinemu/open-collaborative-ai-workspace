import type { Metadata } from "next";
import { MyPayouts } from "@/components/hr/my-payouts";

export const metadata: Metadata = { title: "My payouts" };

/**
 * HR › My payouts (07.19-19; D-05, D-31, HRC-09): what the viewer sends or pays, newest month first, with the same
 * marks as the step cards in chat. `?period=` (the cards' Open in panel) is accepted; every step stays listed so
 * nothing open is hidden. The API lists only the caller's own steps.
 */
export default function HrPayoutsPage() {
  return <MyPayouts />;
}
