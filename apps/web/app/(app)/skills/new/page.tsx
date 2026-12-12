import type { Metadata } from "next";
import { Suspense } from "react";
import { ModuleGate } from "@/components/shell/module-gate";
import { NewSkillContainer } from "@/components/skills/skills-containers";

export const metadata: Metadata = { title: "New skill" };

/** `/skills/new?draft=<id>` (07.27 D-13): a new personal skill, optionally from an agent's draft. */
export default async function NewSkillRoute() {
  return (
    <ModuleGate module="skills">
      <Suspense>
        <NewSkillContainer />
      </Suspense>
    </ModuleGate>
  );
}
