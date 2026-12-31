import type { ReactNode } from "react";
import WorkZoneLayout from "@/app/(app)/work-zone/layout";
import { PeopleView } from "@/components/work-zone/people/people-view";
import { ProjectPage } from "@/components/work-zone/projects/project-page";
import { ProjectsIndex } from "@/components/work-zone/projects/projects-index";
import { SessionView } from "@/components/work-zone/session-view";
import { TerminalPage } from "@/components/work-zone/terminal/terminal-page";
import { WorkZoneHome } from "@/components/work-zone/work-zone-home";
import { projectTabOf } from "@/lib/work-zone-routes";
import type { LocalRoute } from "./router";
import { PageUnavailable } from "./routes";

export function WorkZoneContent({ route }: { route: LocalRoute }) {
  const { id, unitId } = route.params;
  let content: ReactNode;
  switch (route.kind) {
    case "work-home":
      content = <WorkZoneHome />;
      break;
    case "work-people":
      content = <PeopleView />;
      break;
    case "work-projects":
      content = <ProjectsIndex />;
      break;
    case "work-project":
      content = unitId && (
        <ProjectPage key={unitId} unitId={unitId} tab={projectTabOf(route.search.get("tab"))} />
      );
      break;
    case "work-session":
      content = id && <SessionView key={id} id={id} />;
      break;
    case "work-terminal":
      content = id && <TerminalPage id={id} />;
      break;
    default:
      return <PageUnavailable />;
  }
  return <WorkZoneLayout>{content}</WorkZoneLayout>;
}

export default WorkZoneContent;
