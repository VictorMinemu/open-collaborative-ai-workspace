import { HrTimeWeekQuery, Id, Period } from "@ocw/contracts";
import { lazy, type ReactNode } from "react";

import { hrTabsFor } from "@/components/hr/hr-tabs";
import { MonthRun } from "@/components/hr/month-run";

import { ModuleGate, ModuleSkeleton } from "@/components/shell/module-gate";

const BuiltinSkillContainer = lazy(() =>
  import("@/components/skills/skills-containers").then((m) => ({ default: m.BuiltinSkillContainer })),
);
const SkillPageContainer = lazy(() =>
  import("@/components/skills/skills-containers").then((m) => ({ default: m.SkillPageContainer })),
);
const PackPageContainer = lazy(() =>
  import("@/components/skills/pack-page").then((m) => ({ default: m.PackPageContainer })),
);

import { useHrAccess } from "@/lib/hr-queries";
import type { LocalRoute } from "./router";
import { PageUnavailable } from "./routes";

const AgentPage = lazy(() => import("@/components/bots/agent-page").then((m) => ({ default: m.AgentPage })));
const ConnectorPage = lazy(() =>
  import("@/components/connectors/connector-page").then((m) => ({ default: m.ConnectorPage })),
);
const ManagerAbsences = lazy(() =>
  import("@/components/hr/absence-requests").then((m) => ({ default: m.ManagerAbsences })),
);
const MyTime = lazy(() => import("@/components/hr/my-time").then((m) => ({ default: m.MyTime })));
const PersonPage = lazy(() => import("@/components/hr/person-page").then((m) => ({ default: m.PersonPage })));
const TeamCalendar = lazy(() =>
  import("@/components/hr/team-calendar").then((m) => ({ default: m.TeamCalendar })),
);
const TimeWeek = lazy(() => import("@/components/hr/time-week").then((m) => ({ default: m.TimeWeek })));
const MemoryShell = lazy(() =>
  import("@/components/memory/memory-shell").then((m) => ({ default: m.MemoryShell })),
);
const ReviewLink = lazy(() =>
  import("@/components/mini-apps/mini-app-approval").then((m) => ({ default: m.ReviewLink })),
);
const AppPage = lazy(() => import("@/components/apps/app-page").then((m) => ({ default: m.AppPage })));
const MiniAppPanel = lazy(() =>
  import("@/components/mini-apps/mini-app-panel").then((m) => ({ default: m.MiniAppPanel })),
);
const MiniApps = lazy(() =>
  import("@/components/mini-apps/mini-apps").then((m) => ({ default: m.MiniApps })),
);
const PrivateReview = lazy(() =>
  import("@/components/mini-apps/private-review").then((m) => ({ default: m.PrivateReview })),
);
const TeamPage = lazy(() => import("@/components/teams/team-page").then((m) => ({ default: m.TeamPage })));

// These wrappers are client-safe. Parameterized server pages are adapted below.
const HrRoot = lazy(() => import("@/app/(app)/hr/page"));
const HrLayout = lazy(() => import("@/app/(app)/hr/layout"));
const MyHrLayout = lazy(() => import("@/app/(app)/hr/me/layout"));
const MyHr = lazy(() => import("@/app/(app)/hr/me/page"));
const MyProfile = lazy(() => import("@/app/(app)/hr/me/profile/page"));
const MyTimeOff = lazy(() => import("@/app/(app)/hr/me/time-off/page"));
const MyPayouts = lazy(() => import("@/app/(app)/hr/payouts/page"));
const People = lazy(() => import("@/app/(app)/hr/people/page"));
const ImportPeople = lazy(() => import("@/app/(app)/hr/people/import/page"));
const HrSettings = lazy(() => import("@/app/(app)/hr/settings/page"));
const Bots = lazy(() => import("@/app/(app)/bots/page"));
const Automations = lazy(() => import("@/app/(app)/bots/automations/page"));
const Teams = lazy(() => import("@/app/(app)/teams/page"));
const Skills = lazy(() => import("@/app/(app)/skills/page"));
const ImportSkills = lazy(() => import("@/app/(app)/skills/import/page"));
const NewSkill = lazy(() => import("@/app/(app)/skills/new/page"));
const Messaging = lazy(() => import("@/app/(app)/messaging/page"));
const Search = lazy(() => import("@/app/(app)/search/page"));
const ProposalsLayout = lazy(() => import("@/app/(app)/memory/proposals/layout"));
const Proposal = lazy(() => import("@/app/(app)/memory/proposals/[id]/page"));

export function HrAccessGate({ pathname, children }: { pathname: string; children: ReactNode }) {
  const access = useHrAccess();
  if (access.isPending) return <ModuleSkeleton />;
  if (!access.data || access.isError) return <PageUnavailable />;
  const permitted =
    pathname === "/hr" ||
    hrTabsFor(access.data).some(({ href }) => pathname === href || pathname.startsWith(`${href}/`));
  return permitted ? children : <PageUnavailable />;
}

export function HrPage({ route }: { route: LocalRoute }) {
  const { params, search } = route;
  const id = (key: string) => Id.safeParse(search.get(key)).data ?? null;
  const month = (key: string) => Period.safeParse(search.get(key)).data;
  switch (route.pattern) {
    case "/hr":
      return <HrRoot />;
    case "/hr/month": {
      const period = month("period");
      return <MonthRun key={period ?? "default"} period={period} />;
    }
    case "/hr/absences":
      return (
        <ManagerAbsences focusId={id("absence")}>
          <TeamCalendar month={month("month") ?? null} groupId={id("group")} />
        </ManagerAbsences>
      );
    case "/hr/time":
      return (
        <TimeWeek
          start={HrTimeWeekQuery.shape.start.safeParse(search.get("start")).data ?? null}
          groupId={id("group")}
          only={HrTimeWeekQuery.shape.only.safeParse(search.get("only")).data ?? null}
          personId={id("person")}
        />
      );
    case "/hr/people":
      return <People />;
    case "/hr/people/[personId]":
      return (
        params.personId && (
          <PersonPage key={params.personId} personId={params.personId} tab={search.get("tab") ?? undefined} />
        )
      );
    case "/hr/people/import":
      return <ImportPeople />;
    case "/hr/settings":
      return <HrSettings />;
    case "/hr/payouts":
      return <MyPayouts />;
    case "/hr/me":
      return <MyHr />;
    case "/hr/me/profile":
      return <MyProfile />;
    case "/hr/me/time-off":
      return <MyTimeOff />;
    case "/hr/me/time": {
      const fix = search.get("fix");
      return <MyTime {...(fix ? { fix } : {})} />;
    }
    default:
      return <PageUnavailable />;
  }
}

function Operations({ route }: { route: LocalRoute }) {
  const { pattern, params, search } = route;
  switch (route.kind) {
    case "hr": {
      const page = <HrPage route={route} />;
      return (
        <HrLayout>
          <HrAccessGate pathname={route.pathname}>
            {route.pathname === "/hr/me" || route.pathname.startsWith("/hr/me/") ? (
              <MyHrLayout>{page}</MyHrLayout>
            ) : (
              page
            )}
          </HrAccessGate>
        </HrLayout>
      );
    }
    case "teams":
      return params.unitId ? <TeamPage key={params.unitId} unitId={params.unitId} /> : <Teams />;
    case "bots":
      return params.agentId ? (
        <ModuleGate module="bots">
          <AgentPage key={params.agentId} agentId={params.agentId} />
        </ModuleGate>
      ) : pattern === "/bots/automations" ? (
        <Automations />
      ) : (
        <Bots />
      );
    case "connectors":
      return params.serverId && <ConnectorPage key={params.serverId} id={params.serverId} />;
    case "messaging":
      return <Messaging />;
    case "search":
      return <Search />;
    case "memory":
      return (
        <ModuleGate module="memory">
          {pattern === "/memory/proposals" || pattern === "/memory/proposals/[id]" ? (
            <ProposalsLayout>{params.id ? <Proposal /> : null}</ProposalsLayout>
          ) : (
            <MemoryShell scopeId={params.scopeId} segments={route.segments} />
          )}
        </ModuleGate>
      );
    case "skills":
      if (pattern === "/skills/import") return <ImportSkills />;
      if (pattern === "/skills/new") return <NewSkill />;
      if (params.skillId)
        return (
          <ModuleGate module="skills">
            <SkillPageContainer key={params.skillId} skillId={params.skillId} />
          </ModuleGate>
        );
      if (params.name)
        return (
          <ModuleGate module="skills">
            <BuiltinSkillContainer key={params.name} name={params.name} />
          </ModuleGate>
        );
      if (params.packId)
        return (
          <ModuleGate module="skills">
            <PackPageContainer key={params.packId} packId={params.packId} />
          </ModuleGate>
        );
      return <Skills />;
    case "mini-apps": {
      // A publisher's viewer lives on a separate verified origin. Never embed its
      // document in the privileged route or read the web server's environment here.
      const { appId } = params;
      const draft = search.get("draft"),
        review = search.get("review");
      return (
        <ModuleGate module="mini_apps">
          {!appId ? (
            <MiniApps viewer={null} />
          ) : draft ? (
            <PrivateReview appId={appId} id={draft} viewer={null} />
          ) : review ? (
            <ReviewLink appId={appId} id={review} />
          ) : (
            <AppPage key={appId} appId={appId} older={<MiniAppPanel appId={appId} viewer={null} />} />
          )}
        </ModuleGate>
      );
    }
    default:
      return <PageUnavailable />;
  }
}
export default Operations;
