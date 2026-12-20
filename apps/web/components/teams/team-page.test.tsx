import type {
  MeResponse,
  MyPermissions,
  OrgUnit,
  Permission,
  UnitMember,
  UnitPersonPreview,
  WorkProjectParent,
} from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type * as InviteModule from "@/components/settings/invite-form";
import { orgKeys } from "@/lib/org-queries";
import { permissionKeys } from "@/lib/permissions";
import { queryKeys } from "@/lib/queries";
import { wpKeys } from "@/lib/work-project-queries";
import { UnitDetail } from "../organization/unit-detail";
import { UnitDialogsProvider } from "../organization/unit-dialogs";
import { buildTree } from "../organization/unit-meta";
import { INVITE_COPY, InviteDialogBody } from "./invite-dialog";
import { firstLeadName, peopleHint, TEAM_COPY, TeamPageContent } from "./team-page";

/** The props the team's Invite dialog hands the one invite form (the real form still renders). */
const inviteFormProps = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock("@/components/settings/invite-form", async (importOriginal) => {
  const actual = await importOriginal<typeof InviteModule>();
  return {
    ...actual,
    InviteForm: (props: Parameters<typeof actual.InviteForm>[0]) => {
      inviteFormProps.push(props);
      return <actual.InviteForm {...props} />;
    },
  };
});

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: unknown } & Record<string, unknown>) => (
    <a href={href} {...(rest as object)}>
      {children as never}
    </a>
  ),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/teams",
  useSearchParams: () => new URLSearchParams(),
}));

/**
 * The team page (07.22 D-03, D-13, D-14, UI-SPEC § 4): people, sub-teams and projects of one team, with exactly the
 * actions the API's `viewerCan` and `/me/permissions` allow, and a named person to ask otherwise (P5). Every answer is
 * seeded in the query cache and the page is rendered to static markup in node.
 */

/** Visible words only (tags stripped, entities of the copy decoded). */
const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();

let seq = 0;
const id = () => `01a11635-d6e7-7c87-9f17-${String(++seq).padStart(12, "0")}`;
const NOW = "2026-12-08T10:00:00.000Z";
const ORG = id();
const ME = id();

const person = (displayName: string, userId = id()): UnitPersonPreview => ({
  userId,
  displayName,
  avatarUrl: null,
});

function unit(over: Partial<OrgUnit> & Pick<OrgUnit, "name">): OrgUnit {
  const uid = over.id ?? id();
  return {
    id: uid,
    parentId: null,
    kind: "team",
    path: [uid],
    memberCount: 0,
    leadCount: 0,
    viewerCan: ["unit.read"],
    createdAt: NOW,
    updatedAt: NOW,
    viewerIsMember: false,
    viewerIsLead: false,
    leadPreview: [],
    memberPreview: [],
    ...over,
  };
}

function child(parent: OrgUnit, over: Partial<OrgUnit> & Pick<OrgUnit, "name">): OrgUnit {
  const uid = over.id ?? id();
  return unit({ ...over, id: uid, parentId: parent.id, path: [...parent.path, uid] });
}

const ANA = person("Ana Ruiz");
const sales = unit({ name: "Sales & Marketing", kind: "department", memberCount: 14, leadCount: 1 });

/** Marketing as each viewer sees it: the same unit, a different `viewerCan`. */
function marketingFor(viewerCan: Permission[], over: Partial<OrgUnit> = {}) {
  const marketing = child(sales, {
    id: MARKETING_ID,
    name: "Marketing",
    memberCount: 2,
    leadCount: 1,
    leadPreview: [ANA],
    viewerCan,
    ...over,
  });
  const content = child(marketing, { id: CONTENT_ID, name: "Content", memberCount: 3 });
  const spring = child(marketing, {
    id: SPRING_ID,
    name: "Spring campaign",
    kind: "project",
    memberCount: 4,
  });
  const autumn = child(marketing, { id: AUTUMN_ID, name: "Autumn launch", kind: "project", memberCount: 2 });
  return { marketing, units: [sales, marketing, content, spring, autumn] };
}
const MARKETING_ID = id();
const CONTENT_ID = id();
const SPRING_ID = id();
const AUTUMN_ID = id();

const LEAD_CAN: Permission[] = ["unit.read", "unit.members.manage", "unit.subunits.manage"];
const ADMIN_CAN: Permission[] = ["unit.read", "unit.manage", "unit.members.manage"];
const MEMBER_CAN: Permission[] = ["unit.read"];

const MEMBERS: UnitMember[] = [
  {
    userId: ANA.userId,
    displayName: "Ana Ruiz",
    avatarUrl: null,
    orgRole: "lead",
    role: "lead",
    status: "active",
    addedAt: NOW,
  },
  {
    userId: ME,
    displayName: "Leo Park",
    avatarUrl: null,
    orgRole: "standard",
    role: "member",
    status: "active",
    addedAt: NOW,
  },
];

const me: MeResponse = {
  user: { id: ME, name: "Leo Park", email: "leo@acme.test", image: null },
  organization: { id: ORG, name: "Acme", slug: "acme", role: "standard" },
  sessionId: "s1",
};

const parent = (u: OrgUnit): WorkProjectParent => ({
  id: u.id,
  name: u.name,
  kind: u.kind === "department" ? "department" : "team",
  trail: [],
  topId: sales.id,
});

function renderPage({
  units,
  permissions,
  parents = [],
  unitId = MARKETING_ID,
  members = MEMBERS,
  nested = false,
}: {
  units: OrgUnit[] | undefined;
  permissions: MyPermissions;
  parents?: OrgUnit[];
  unitId?: string;
  members?: UnitMember[];
  nested?: boolean;
}): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(queryKeys.me, me);
  qc.setQueryData(permissionKeys.mine, permissions);
  qc.setQueryData(wpKeys.parents, { parents: parents.map(parent) });
  qc.setQueryData(orgKeys.unitMembers(unitId), { members });
  const tree = buildTree(units ?? []);
  const selected = nested ? tree.byId.get(unitId) : undefined;
  const page: ReactElement = (
    <QueryClientProvider client={qc}>
      <UnitDialogsProvider tree={tree} onCreated={() => {}} onMoved={() => {}} onDeleted={() => {}}>
        {selected ? (
          <UnitDetail unit={selected} tree={tree} onSelect={() => {}} />
        ) : (
          <TeamPageContent
            unitId={unitId}
            units={units}
            isError={false}
            retrying={false}
            onRetry={() => {}}
          />
        )}
      </UnitDialogsProvider>
    </QueryClientProvider>
  );
  return renderToStaticMarkup(page);
}

const WZ: Permission[] = ["work_session.read"];
const leadPerms: MyPermissions = { role: "lead", permissions: [...WZ, "invitation.create"] };
const memberPerms: MyPermissions = { role: "standard", permissions: [...WZ] };
const adminPerms: MyPermissions = {
  role: "admin",
  permissions: [...WZ, "invitation.create", "unit.manage", "rule.read"],
};

describe("peopleHint (P5)", () => {
  it("names the first lead, or an admin without one", () => {
    expect(peopleHint("Ana Ruiz", true)).toBe("Ask Ana Ruiz to add people.");
    expect(peopleHint(null, true)).toBe("Ask an admin to add people.");
  });

  it("adds whom to ask for an invitation when the viewer can't invite", () => {
    expect(peopleHint("Ana Ruiz", false)).toBe(
      "Ask Ana Ruiz to add people. Ask Ana Ruiz to invite someone new.",
    );
    expect(peopleHint(null, false)).toBe("Ask an admin to add people. Ask an admin to invite someone new.");
  });

  it("never names the viewer themselves", () => {
    const u = unit({ name: "Web", leadCount: 2, leadPreview: [person("Leo Park", ME), ANA] });
    expect(firstLeadName(u, ME)).toBe("Ana Ruiz");
    expect(
      firstLeadName(unit({ name: "Solo", leadCount: 1, leadPreview: [person("Leo", ME)] }), ME),
    ).toBeNull();
    expect(firstLeadName(unit({ name: "None" }), ME)).toBeNull();
  });
});

describe("TeamPage, a lead's view (D-03)", () => {
  const { marketing, units } = marketingFor(LEAD_CAN, { viewerIsLead: true });
  const markup = renderPage({ units, permissions: leadPerms, parents: [marketing] });
  const words = text(markup);

  it("puts the team sections directly under the team title", () => {
    const headings = [...markup.matchAll(/<h([1-6])\b[^>]*>(.*?)<\/h\1>/gu)];
    expect(headings[0]?.[1]).toBe("1");
    const people = headings.find((match) => text(match[2] ?? "").includes("People"));
    expect(people?.[1]).toBe("2");
  });

  it("keeps the nested unit sections one level below the organization detail heading", () => {
    const detail = renderPage({ units, permissions: leadPerms, nested: true });
    const headings = [...detail.matchAll(/<h([1-6])\b[^>]*>(.*?)<\/h\1>/gu)];
    expect(headings[0]?.[1]).toBe("2");
    const people = headings.find((match) => text(match[2] ?? "").includes("People"));
    expect(people?.[1]).toBe("3");
  });

  it("shows the back link, the title and the kind with the trail", () => {
    expect(markup).toContain('data-testid="team-page"');
    expect(markup).toContain('href="/teams"');
    expect(markup).toContain('aria-label="Back to Teams"');
    expect(markup).toMatch(/<h1[^>]*>.*Marketing.*<\/h1>/);
    expect(words).toContain("Team · Sales & Marketing");
  });

  it("shows the Stat strip with Sub-teams counting only teams and departments", () => {
    expect(words).toMatch(/Members 2 Leads 1 Sub-teams 1/);
  });

  it("shows People with Add people and its default description", () => {
    expect(markup).toContain('data-testid="unit-members"');
    expect(markup).toContain('data-testid="add-people"');
    expect(words).toContain("Direct members of this team and who leads it.");
    expect(words).not.toContain("to add people.");
  });

  it("lists sub-teams as links to their team page, with New sub-team", () => {
    expect(markup).toContain('data-testid="new-sub-team"');
    expect(markup).toContain(`href="/teams/${CONTENT_ID}"`);
    expect(markup).not.toContain(`href="/teams/${SPRING_ID}"`);
  });

  it("lists the team's projects alphabetically, with New project", () => {
    expect(markup).toContain('data-testid="team-new-project"');
    const rows = [...markup.matchAll(/data-testid="team-project-row"[^>]*>/g)];
    expect(rows).toHaveLength(2);
    const hrefs = [...markup.matchAll(/href="(\/work-zone\/projects\/[^"]+)"/g)].map((m) => m[1]);
    expect(hrefs).toEqual([`/work-zone/projects/${AUTUMN_ID}`, `/work-zone/projects/${SPRING_ID}`]);
  });

  it("shows no admin link", () => {
    expect(words).not.toContain("Organization settings for");
  });
});

describe("TeamPage, a member's view (P5)", () => {
  it("has no Add people, names the lead to ask and offers no New sub-team", () => {
    const { units } = marketingFor(MEMBER_CAN, { viewerIsMember: true });
    const markup = renderPage({ units, permissions: memberPerms });
    const words = text(markup);
    expect(markup).not.toContain('data-testid="add-people"');
    expect(words).toContain("Ask Ana Ruiz to add people.");
    expect(markup).not.toContain('data-testid="new-sub-team"');
    expect(markup).not.toContain('data-testid="team-new-project"');
    // The sub-team still shows: reading is allowed, creating is not.
    expect(markup).toContain(`href="/teams/${CONTENT_ID}"`);
  });

  it("asks an admin when the team has no lead", () => {
    const { units } = marketingFor(MEMBER_CAN, { leadCount: 0, leadPreview: [] });
    const words = text(renderPage({ units, permissions: memberPerms }));
    expect(words).toContain("Ask an admin to add people.");
  });

  it("drops the Projects section when the Work Zone is off for the viewer", () => {
    const { units } = marketingFor(MEMBER_CAN);
    const markup = renderPage({ units, permissions: { role: "standard", permissions: [] } });
    expect(markup).not.toContain('data-testid="team-projects"');
    expect(markup).not.toContain('data-testid="team-project-row"');
  });

  it("shows 'No projects in {team} yet.' without projects", () => {
    const marketing = child(sales, { id: MARKETING_ID, name: "Marketing", viewerCan: MEMBER_CAN });
    const words = text(renderPage({ units: [sales, marketing], permissions: memberPerms }));
    expect(words).toContain("No projects in Marketing yet.");
    // No children and no right to create: the Sub-teams section is absent.
    expect(words).not.toContain("Sub-teams 0 Nothing");
    expect(words).not.toContain("Nothing inside Marketing yet.");
  });
});

describe("TeamPage, an admin's view (D-13)", () => {
  it("links to the organization settings of this team", () => {
    const { units } = marketingFor(ADMIN_CAN);
    const markup = renderPage({ units, permissions: adminPerms });
    expect(text(markup)).toContain("Organization settings for Marketing");
    expect(markup).toContain(`href="/settings/organization?unit=${MARKETING_ID}"`);
    expect(markup).toContain('data-testid="unit-menu"');
  });

  it("offers New sub-team and says nothing is inside an empty team", () => {
    const marketing = child(sales, { id: MARKETING_ID, name: "Marketing", viewerCan: ADMIN_CAN });
    const markup = renderPage({ units: [sales, marketing], permissions: adminPerms });
    expect(markup).toContain('data-testid="new-sub-team"');
    expect(text(markup)).toContain("Nothing inside Marketing yet.");
  });
});

describe("TeamPage states (UI-SPEC § 4.8)", () => {
  it("shows the gone state for an unknown id", () => {
    const { units } = marketingFor(LEAD_CAN);
    const markup = renderPage({ units, permissions: leadPerms, unitId: id() });
    expect(text(markup)).toContain(TEAM_COPY.goneTitle);
    expect(text(markup)).toContain("It may have been renamed, moved or deleted.");
    expect(text(markup)).toContain("Back to Teams");
    expect(markup).toContain('href="/teams"');
    expect(markup).not.toContain('data-testid="team-page"');
  });

  it("shows the gone state for a project id (projects live in the Work Zone)", () => {
    const { units } = marketingFor(LEAD_CAN);
    const markup = renderPage({ units, permissions: leadPerms, unitId: SPRING_ID });
    expect(text(markup)).toContain("This team isn't here anymore");
  });

  it("shows a skeleton while the units load", () => {
    const markup = renderPage({ units: undefined, permissions: leadPerms });
    expect(markup).toContain('data-testid="team-page-loading"');
  });
});

describe("Invite (D-14, R11)", () => {
  it("offers Invite to a lead who holds invitation.create", () => {
    const { units } = marketingFor(LEAD_CAN, { viewerIsLead: true });
    const markup = renderPage({ units, permissions: leadPerms });
    expect(markup).toContain('data-testid="team-invite"');
    expect(markup).toContain('aria-label="Invite someone to Marketing"');
  });

  it("hides Invite without a role ceiling, even with invitation.create", () => {
    const { units } = marketingFor(MEMBER_CAN);
    const markup = renderPage({
      units,
      permissions: { role: "standard", permissions: [...WZ, "invitation.create"] },
    });
    expect(markup).not.toContain('data-testid="team-invite"');
  });

  it("tells a member who can't invite whom to ask", () => {
    const { units } = marketingFor(MEMBER_CAN, { viewerIsMember: true });
    const markup = renderPage({ units, permissions: memberPerms });
    expect(markup).not.toContain('data-testid="team-invite"');
    expect(text(markup)).toContain("Ask Ana Ruiz to add people. Ask Ana Ruiz to invite someone new.");
  });

  it("titles and describes the dialog with the team", () => {
    expect(INVITE_COPY.title("Marketing")).toBe("Invite someone to Marketing");
    expect(INVITE_COPY.description("Marketing")).toBe(
      "Create a link and send it to them. When they join, they're added to Marketing.",
    );
  });

  it("renders the one invite form on Standard with Create invite link, carrying the team", () => {
    const { marketing } = marketingFor(LEAD_CAN);
    inviteFormProps.length = 0;
    const qc = new QueryClient();
    const markup = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <InviteDialogBody unit={marketing} roles={["standard", "developer"]} />
      </QueryClientProvider>,
    );
    expect(markup).toContain('data-testid="invite-member-form"');
    expect(text(markup)).toContain("Standard");
    expect(text(markup)).toContain("Create invite link");
    expect(inviteFormProps.at(-1)).toMatchObject({
      unitId: MARKETING_ID,
      defaultRole: "standard",
      submitLabel: "Create invite link",
      roles: ["standard", "developer"],
    });
  });
});

describe("People rows (07.22 polish): the team role is the only role label", () => {
  // Leo leads in the organization but is only a member of this team: the row must not read "Member … Team Lead".
  const rows: UnitMember[] = [
    MEMBERS[0] as UnitMember,
    { ...(MEMBERS[1] as UnitMember), orgRole: "lead" },
    { ...(MEMBERS[1] as UnitMember), userId: id(), displayName: "Pia Gómez", orgRole: "standard" },
  ];
  const rowsOf = (markup: string) =>
    [...markup.matchAll(/<li[^>]*data-testid="unit-member"[\s\S]*?<\/li>/g)].map((m) => text(m[0]));

  it("shows a reader the team badge only, never the organization role", () => {
    const { units } = marketingFor(MEMBER_CAN, { viewerIsMember: true });
    const people = rowsOf(renderPage({ units, permissions: memberPerms, members: rows }));
    expect(people).toHaveLength(3);
    for (const row of people) {
      expect(row).not.toMatch(/Team Lead|Standard User|Organization role/);
    }
    expect(people[1]).toContain("Member");
  });

  it("shows a lead without the Lead switch the team badge only", () => {
    const { units } = marketingFor(LEAD_CAN, { viewerIsLead: true });
    const people = rowsOf(renderPage({ units, permissions: leadPerms, members: rows }));
    for (const row of people) expect(row).not.toMatch(/Team Lead|Standard User|Organization role/);
  });

  it("names the organization role, labelled as such, where it decides the Lead switch", () => {
    const { units } = marketingFor(ADMIN_CAN);
    const people = rowsOf(renderPage({ units, permissions: adminPerms, members: rows }));
    expect(people[1]).toContain("Organization role: Team Lead");
    expect(people[2]).toContain("Organization role: Standard User");
    // The bare organization role never sits next to the team badge.
    expect(people[1]?.replace("Organization role: Team Lead", "")).not.toContain("Team Lead");
  });

  it("still says Deactivated for anyone", () => {
    const { units } = marketingFor(MEMBER_CAN, { viewerIsMember: true });
    const gone = [{ ...(MEMBERS[1] as UnitMember), status: "deactivated" as const }];
    expect(rowsOf(renderPage({ units, permissions: memberPerms, members: gone }))[0]).toContain(
      "Deactivated",
    );
  });
});

describe("Section headers (07.22 polish): the action shares the heading's row", () => {
  it("puts each section's action right after its heading, before the description", () => {
    const { marketing, units } = marketingFor(LEAD_CAN, { viewerIsLead: true });
    const markup = renderPage({ units, permissions: leadPerms, parents: [marketing] });
    const people = markup.slice(markup.indexOf('data-testid="unit-members"'));
    expect(people.indexOf('data-testid="add-people"')).toBeLessThan(
      people.indexOf("Direct members of this team"),
    );
    expect(people.indexOf("People")).toBeLessThan(people.indexOf('data-testid="add-people"'));
  });
});
