import type { Metadata } from "next";
import { TeamPage } from "@/components/teams/team-page";

export const metadata: Metadata = { title: "Team" };

/** `/teams/<unitId>` (07.22 D-03, D-13): one team's people, sub-teams and projects. The API decides what is shown. */
export default async function TeamRoute({ params }: { params: Promise<{ unitId: string }> }) {
  const { unitId } = await params;
  return <TeamPage key={unitId} unitId={unitId} />;
}
