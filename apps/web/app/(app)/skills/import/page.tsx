import type { Metadata } from "next";
import { Suspense } from "react";
import { ModuleGate } from "@/components/shell/module-gate";
import { ImportSkillsContainer } from "@/components/skills/skills-containers";

export const metadata: Metadata = { title: "Import skills" };

/** `/skills/import?id=<importId>&update=<skillId>` (07.27 D-29): import skills from a ZIP or a Git repository. */
export default async function ImportSkillsRoute() {
  return (
    <ModuleGate module="skills">
      <Suspense>
        <ImportSkillsContainer />
      </Suspense>
    </ModuleGate>
  );
}
