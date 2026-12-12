import type { Metadata } from "next";
import { Suspense } from "react";
import { ModuleGate } from "@/components/shell/module-gate";
import { SkillsSectionContainer } from "@/components/skills/skills-containers";

export const metadata: Metadata = { title: "Skills" };

/**
 * `/skills?tab=mine|shared|team|company|explore&q=` (07.27 D-15, D-17): the Skills section. The Skills module gates
 * it (ModuleOff in place when denied); the list answer and every act are decided by the API.
 */
export default async function SkillsRoute() {
  return (
    <ModuleGate module="skills">
      <Suspense>
        <SkillsSectionContainer />
      </Suspense>
    </ModuleGate>
  );
}
