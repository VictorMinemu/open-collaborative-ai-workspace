import type { Metadata } from "next";
import { Suspense } from "react";
import { ModuleGate } from "@/components/shell/module-gate";
import { SkillPageContainer } from "@/components/skills/skills-containers";

export const metadata: Metadata = { title: "Skill" };

/**
 * `/skills/<skillId>?tab=&path=&v=&compare=&review=&draft=` (07.27 D-16, UI-SPEC R4): one skill's page. The container
 * validates the id and every URL value before any request; a skill the viewer can't read shows the unavailable state.
 */
export default async function SkillRoute({ params }: { params: Promise<{ skillId: string }> }) {
  const { skillId } = await params;
  return (
    <ModuleGate module="skills">
      <Suspense>
        <SkillPageContainer key={skillId} skillId={skillId} />
      </Suspense>
    </ModuleGate>
  );
}
