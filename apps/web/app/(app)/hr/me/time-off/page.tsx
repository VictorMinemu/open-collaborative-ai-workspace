import type { Metadata } from "next";
import { MyTimeOff } from "@/components/hr/my-time-off";

export const metadata: Metadata = { title: "My time off" };

/**
 * HR › My HR › My time off (07.20-13; D-28, D-29, D-33, HRT-05, HRT-06): the person's balances, requests and Request
 * time off. The person's DM card after a decision links here.
 */
export default function HrMyTimeOffPage() {
  return <MyTimeOff />;
}
