import type { Metadata } from "next";
import { MyProfile } from "@/components/hr/my-profile";

export const metadata: Metadata = { title: "Profile" };

/**
 * HR › My HR › Profile (07.21-11; D-21, D-22, D-28, HRO-01): the person's own profile, the private way to fill it, the
 * HR agent's summary waiting for their answer and who changed the record.
 */
export default function HrMyProfilePage() {
  return <MyProfile />;
}
