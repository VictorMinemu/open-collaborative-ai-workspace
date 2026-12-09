import type { Metadata } from "next";
import { TeamsPage } from "@/components/teams/teams-page";

export const metadata: Metadata = { title: "Teams" };

/** `/teams` (07.22 D-13): every member sees who works with whom and who leads each team. */
export default function TeamsRoute() {
  return <TeamsPage />;
}
