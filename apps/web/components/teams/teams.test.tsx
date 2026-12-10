import type { OrgUnit, UnitPersonPreview } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  CreateKindChoice,
  createKindChoices,
  createMenuKinds,
  parentChoiceItems,
  UnitActionsMenu,
  UnitDialogsProvider,
} from "../organization/unit-dialogs";
import { buildTree, canCreateInside } from "../organization/unit-meta";
import {
  groupTeams,
  leadLabel,
  matchesTeam,
  peopleLabel,
  phoneCaption,
  RECENT_DAYS,
  RECENT_MAX,
  recentProjects,
  SEARCH_THRESHOLD,
  TEAMS_COPY,
  teamCaption,
  teamRowLabel,
} from "./model";
import { newTeamTarget } from "./new-team-dialog";
import { TeamRow } from "./team-row";
import { NewTeamButton, TeamsBody } from "./teams-page";

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: unknown } & Record<string, unknown>) => (
    <a href={href} {...(rest as object)}>
      {children as never}
    </a>
  ),
}));

/**
 * The Teams list (07.22 D-13, UI-SPEC § 3, R7, R13): the viewer's own teams first, every other team and department
 * after, with the lead, an avatar stack and the people count, all from one `GET /units` answer. Static markup in node.
 */

const html = (node: React.ReactElement) => renderToStaticMarkup(node);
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

const person = (displayName: string): UnitPersonPreview => ({ userId: id(), displayName, avatarUrl: null });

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

const sales = unit({
  name: "Sales & Marketing",
  kind: "department",
  memberCount: 14,
  leadCount: 1,
  leadPreview: [person("Rob Lee")],
  memberPreview: [person("Rob Lee"), person("Ana Ruiz"), person("Lia Park")],
  viewerIsLead: true,
});
const marketing = child(sales, {
  name: "Marketing",
  memberCount: 8,
  leadCount: 2,
  leadPreview: [person("Ana Ruiz"), person("Leo Park")],
  memberPreview: [person("Ana Ruiz"), person("Leo Park"), person("Pia Moss")],
  viewerIsMember: true,
});
const engineering = unit({ name: "Engineering", kind: "department", memberCount: 1, leadCount: 1 });
const web = child(engineering, {
  name: "Web",
  memberCount: 2,
  leadCount: 1,
  leadPreview: [person("Leo Park")],
  memberPreview: [person("Leo Park"), person("Mia Gate")],
});
const support = unit({ name: "Support", kind: "department" });
const portal = child(web, { name: "Portal", kind: "project", memberCount: 3, viewerIsMember: true });
const ALL = [web, portal, support, marketing, engineering, sales];

describe("groupTeams (R7)", () => {
  it("puts the viewer's direct teams first, the rest after, alphabetical, never projects", () => {
    const { mine, all } = groupTeams(ALL);
    expect(mine.map((u) => u.name)).toEqual(["Marketing", "Sales & Marketing"]);
    expect(all.map((u) => u.name)).toEqual(["Engineering", "Support", "Web"]);
  });

  it("gives each team its parent trail", () => {
    const { mine, all } = groupTeams(ALL);
    expect(mine[0]?.trail).toEqual(["Sales & Marketing"]);
    expect(all.find((t) => t.name === "Web")?.trail).toEqual(["Engineering"]);
    expect(all.find((t) => t.name === "Support")?.trail).toEqual([]);
  });
});

describe("labels (UI-SPEC § 3, Copywriting)", () => {
  it("names the first lead, +n for more, or no lead yet", () => {
    expect(leadLabel(web)).toBe("Leo Park");
    expect(leadLabel({ ...web, leadPreview: [person("Ana Ruiz")] })).toBe("Ana Ruiz");
    expect(leadLabel(marketing)).toBe("Ana Ruiz +1");
    expect(leadLabel({ ...marketing, leadCount: 4 })).toBe("Ana Ruiz +3");
    expect(leadLabel(support)).toBeNull();
  });

  it("counts people with a singular for one", () => {
    expect(peopleLabel(1)).toBe("1 person");
    expect(peopleLabel(0)).toBe("0 people");
    expect(peopleLabel(8)).toBe("8 people");
  });

  it("matches accent- and case-insensitively", () => {
    expect(matchesTeam("cafe", "Café")).toBe(true);
    expect(matchesTeam("MARK", "Marketing")).toBe(true);
    expect(matchesTeam("  web ", "Web")).toBe(true);
    expect(matchesTeam("sales", "Marketing")).toBe(false);
    expect(matchesTeam("", "Anything")).toBe(true);
  });

  it("writes the caption, the phone caption and the row's accessible name", () => {
    const [m] = groupTeams(ALL).mine;
    if (!m) throw new Error("no team");
    expect(teamCaption(m)).toBe("Team · Sales & Marketing");
    expect(teamCaption({ ...m, kind: "department", trail: [] })).toBe("Department");
    expect(phoneCaption(m)).toBe("Ana Ruiz +1 leads · 8 people");
    expect(phoneCaption({ ...m, leadCount: 0, leadPreview: [], memberCount: 1 })).toBe(
      "No lead yet · 1 person",
    );
    expect(teamRowLabel(m)).toBe("Marketing, Team, in Sales & Marketing, led by Ana Ruiz +1, 8 people");
    expect(teamRowLabel({ ...m, trail: [], leadCount: 0, leadPreview: [], memberCount: 0 })).toBe(
      "Marketing, Team, no lead yet, 0 people",
    );
  });
});

describe("TeamRow", () => {
  const [m] = groupTeams(ALL).mine;
  if (!m) throw new Error("no team");
  const row = html(<TeamRow team={m} />);

  it("is a link to the team page with its test id, unit id and full accessible name", () => {
    expect(row).toContain(`href="/teams/${marketing.id}"`);
    expect(row).toContain('data-testid="team-row"');
    expect(row).toContain(`data-unit-id="${marketing.id}"`);
    expect(row).toContain(
      'aria-label="Marketing, Team, in Sales &amp; Marketing, led by Ana Ruiz +1, 8 people"',
    );
  });

  it("shows the name with its title, the caption, the lead, the stack and the count", () => {
    expect(row).toContain('title="Marketing"');
    const t = text(row);
    expect(t).toContain("Team · Sales & Marketing");
    expect(t).toContain("Ana Ruiz +1");
    expect(t).toContain("8 people");
    expect(t).toContain("+5");
  });

  it("hides the avatar stack from assistive technology", () => {
    expect(row).toMatch(
      /data-testid="avatar-stack"[^>]*aria-hidden="true"|aria-hidden="true"[^>]*data-testid="avatar-stack"/,
    );
  });

  it("reads 'No lead yet' and shows only the count with nobody in it", () => {
    const [s] = groupTeams([support]).all;
    if (!s) throw new Error("no team");
    const t = text(html(<TeamRow team={s} />));
    expect(t).toContain("No lead yet");
    expect(t).toContain("0 people");
    expect(html(<TeamRow team={s} />)).not.toContain('data-testid="avatar-stack"');
  });
});

describe("TeamsBody (UI-SPEC § 3.1, § 3.3)", () => {
  const noop = () => {};
  const body = (over: Partial<React.ComponentProps<typeof TeamsBody>> = {}) =>
    html(
      <TeamsBody
        units={ALL}
        isError={false}
        retrying={false}
        onRetry={noop}
        canCreate={false}
        onNewTeam={noop}
        query=""
        onQueryChange={noop}
        {...over}
      />,
    );

  it("renders Your teams then All teams as labelled sections with h2 headings", () => {
    const out = body();
    expect(out).toContain('data-testid="team-group-mine"');
    expect(out).toContain('data-testid="team-group-all"');
    expect(out).toMatch(/<section[^>]*aria-labelledby="teams-mine"/);
    expect(out).toMatch(/<h2[^>]*id="teams-mine"[^>]*>Your teams<\/h2>/);
    expect(out).toMatch(/<h2[^>]*id="teams-all"[^>]*>All teams<\/h2>/);
    expect(out.indexOf("Your teams")).toBeLessThan(out.indexOf("All teams"));
    expect(out).not.toContain(portal.id);
  });

  it("hides search at 8 teams or fewer and shows it above", () => {
    expect(body()).not.toContain('data-testid="teams-search"');
    const many = Array.from({ length: SEARCH_THRESHOLD + 1 }, (_, i) => unit({ name: `Team ${i}` }));
    const out = body({ units: many });
    expect(out).toContain('data-testid="teams-search"');
    expect(out).toContain('aria-label="Search teams"');
    expect(out).toMatch(/role="status"[^>]*>9 teams</);
  });

  it("filters by the query and says when nothing matches", () => {
    const many = [...ALL, ...Array.from({ length: 8 }, (_, i) => unit({ name: `Ops ${i}` }))];
    const filtered = body({ units: many, query: "marke" });
    expect(text(filtered)).toContain("Marketing");
    expect(text(filtered)).not.toContain("Ops 1");
    const none = body({ units: many, query: "zzz" });
    expect(text(none)).toContain("No team matches “zzz”.");
  });

  it("tells a viewer in no team how to find a lead, then lists every team", () => {
    const out = body({ units: [web, support, engineering] });
    expect(text(out)).toContain(TEAMS_COPY.noOwnTeam);
    expect(TEAMS_COPY.noOwnTeam).toBe("You're not in a team yet. Open a team to see who leads it.");
    expect(out).not.toContain('data-testid="team-group-mine"');
    expect(out).toContain('data-testid="team-group-all"');
  });

  it("shows the empty organization per role", () => {
    const member = text(body({ units: [portal] }));
    expect(member).toContain("No teams yet");
    expect(member).toContain("An admin sets up teams. Once you're added to one, it shows here.");
    const creator = body({ units: [], canCreate: true });
    expect(text(creator)).toContain("Create the first team and add the people who work together.");
    expect(creator).toContain('data-testid="new-team"');
    expect(body({ units: [] })).not.toContain('data-testid="new-team"');
  });

  it("shows skeletons while loading and a retry when the request failed", () => {
    expect(body({ units: undefined })).toContain('data-testid="teams-loading"');
    const failed = body({ units: undefined, isError: true });
    expect(failed).toContain('data-testid="server-unreachable"');
    expect(text(failed)).toContain("Couldn't load teams.");
  });
});

describe("creating a team (D-03, D-13, R8)", () => {
  const lead = (u: OrgUnit): OrgUnit => ({ ...u, viewerCan: [...u.viewerCan, "unit.subunits.manage"] });
  const admin = (u: OrgUnit): OrgUnit => ({ ...u, viewerCan: [...u.viewerCan, "unit.manage"] });

  it("canCreateInside: unit.manage or unit.subunits.manage on a team or department", () => {
    expect(canCreateInside(web)).toBe(false);
    expect(canCreateInside(lead(web))).toBe(true);
    expect(canCreateInside(admin(engineering))).toBe(true);
    expect(canCreateInside(lead(portal))).toBe(false);
    expect(canCreateInside(admin(portal))).toBe(false);
  });

  it("offers the kinds the parent may hold: a team holds teams, a department or the top level departments", () => {
    expect(createKindChoices(web)).toEqual(["team"]);
    expect(createKindChoices(engineering)).toEqual(["team", "department"]);
    expect(createKindChoices(null)).toEqual(["department"]);
  });

  it("lists the units the viewer may create in, plus the top level only for org-level unit.manage", () => {
    const units = [lead(web), engineering, lead(sales), marketing];
    const tree = buildTree(units);
    const choices = units.filter(canCreateInside);
    const items = parentChoiceItems({ units: choices, topLevel: false }, "Acme", tree.byId);
    expect(items.map((i) => i.label)).toEqual(["Sales & Marketing", "Web"]);
    expect(items.find((i) => i.label === "Web")?.trail).toBe("Engineering");
    const withTop = parentChoiceItems({ units: choices, topLevel: true }, "Acme", tree.byId);
    expect(withTop[0]).toMatchObject({ value: null, label: "Top level of Acme" });
  });

  it("renders the Team / Department choice with the parent's allowed kinds", () => {
    const both = html(<CreateKindChoice value="team" allowed={["team", "department"]} onChange={() => {}} />);
    expect(both).toContain('role="radiogroup"');
    expect(text(both)).toContain("Team — People who work together.");
    expect(text(both)).toContain("Department — A group of teams.");
    expect(both).toMatch(/aria-checked="true"[^>]*data-kind="team"|data-kind="team"[^>]*aria-checked="true"/);
    const teamOnly = html(<CreateKindChoice value="team" allowed={["team"]} onChange={() => {}} />);
    expect(teamOnly).toMatch(/data-kind="department"[^>]*disabled=""|disabled=""[^>]*data-kind="department"/);
  });

  it("UnitActionsMenu: subunits.manage alone offers create inside only; unit.manage is unchanged", () => {
    expect(createMenuKinds(lead(engineering), ["department", "team", "project"])).toEqual({
      create: ["department", "team"],
      manage: false,
    });
    expect(createMenuKinds(admin(engineering), ["department", "team", "project"])).toEqual({
      create: ["department", "team", "project"],
      manage: true,
    });
    expect(createMenuKinds(engineering, ["department", "team", "project"])).toEqual({
      create: [],
      manage: false,
    });

    const render = (u: OrgUnit) => {
      const tree = buildTree([u]);
      const node = tree.byId.get(u.id);
      if (!node) throw new Error("no node");
      return html(
        <UnitDialogsProvider tree={tree} onCreated={() => {}} onMoved={() => {}} onDeleted={() => {}}>
          <UnitActionsMenu unit={node} createKinds={["team"]} />
        </UnitDialogsProvider>,
      );
    };
    expect(render(web)).not.toContain('data-testid="unit-menu"');
    expect(render(lead(web))).toContain('data-testid="unit-menu"');
  });

  it("New team shows when the viewer may create somewhere, preferring a unit they lead", () => {
    expect(newTeamTarget([web, engineering], false)).toBeNull();
    const asAdmin = newTeamTarget([], true);
    expect(asAdmin).toMatchObject({ parent: null, kind: "department", parentChoices: { topLevel: true } });
    const ledWeb = { ...lead(web), viewerIsLead: true };
    const asLead = newTeamTarget([engineering, ledWeb, lead(support)], false);
    expect(asLead?.parent?.id).toBe(web.id);
    expect(asLead?.kind).toBe("team");
    expect(asLead?.parentChoices.units.map((u) => u.name)).toEqual(["Support", "Web"]);
    expect(asLead?.parentChoices.topLevel).toBe(false);
    const adminWithUnits = newTeamTarget([admin(engineering), web], true);
    expect(adminWithUnits?.parent?.id).toBe(engineering.id);
    expect(adminWithUnits?.kind).toBe("team");
  });

  it("the header button keeps its name as a 44 px icon button on phones", () => {
    const out = html(<NewTeamButton onClick={() => {}} />);
    expect(out).toContain('data-testid="new-team"');
    expect(out).toContain('aria-label="New team"');
    expect(out).toContain("max-sm:size-11");
  });
});

describe("TeamRow visual contract (UI-SPEC § 3.1-3.2, Spacing)", () => {
  const [m] = groupTeams(ALL).mine;
  if (!m) throw new Error("no team");
  const row = html(<TeamRow team={m} />);

  it("folds the lead into a phone caption '{lead} leads · {n} people', shown only below 768 px", () => {
    expect(row).toMatch(/class="[^"]*md:hidden[^"]*"[^>]*>Ana Ruiz \+1 leads · 8 people</);
    expect(row).toMatch(/class="[^"]*max-md:hidden[^"]*"[^>]*>Team · Sales &amp; Marketing</);
  });

  it("is 56 px tall on desktop and 64 px on phones, with the desktop grid from 768 px", () => {
    expect(row).toContain("min-h-14");
    expect(row).toContain("max-md:min-h-16");
    expect(row).toContain("md:grid-cols-[minmax(0,1fr)_12rem_10rem_1rem]");
  });

  it("shows three avatars on desktop and two on phones", () => {
    expect(row.match(/data-testid="avatar-stack"/g)).toHaveLength(2);
    expect(row).toMatch(/data-testid="avatar-stack"[^>]*class="[^"]*max-md:hidden/);
    // 8 people: 3 avatars + "+5" from 768 px, 2 avatars + "+6" below.
    expect(text(row)).toContain("+5");
    expect(text(row)).toContain("+6");
  });
});

describe("New in your teams (07.22 D-01, offline leads)", () => {
  const now = Date.parse(NOW);
  const ago = (ms: number) => new Date(now - ms).toISOString();
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;
  const project = (parent: OrgUnit, name: string, createdAt: string, over: Partial<OrgUnit> = {}) =>
    child(parent, { name, kind: "project", createdAt, updatedAt: createdAt, ...over });

  // The viewer leads Sales & Marketing (`sales`); Marketing is inside it; Web is not led by the viewer.
  const spring = project(marketing, "Spring campaign", ago(2 * HOUR));
  const launch = project(sales, "Launch kit", ago(3 * DAY));
  const stale = project(marketing, "Old brief", ago(RECENT_DAYS * DAY + HOUR));
  const elsewhere = project(web, "Web revamp", ago(HOUR));

  it("lists projects created in the last 7 days under units the viewer leads, newest first, with the team", () => {
    const out = recentProjects([sales, marketing, web, spring, launch, stale, elsewhere, portal], now);
    expect(out.map((p) => p.name)).toEqual(["Spring campaign", "Launch kit"]);
    expect(out[0]?.team).toBe("Marketing");
    expect(out[1]?.team).toBe("Sales & Marketing");
  });

  it("keeps at most 5 and is empty when the viewer leads nothing", () => {
    const many = Array.from({ length: RECENT_MAX + 2 }, (_, i) =>
      project(marketing, `P${i}`, ago((i + 1) * HOUR)),
    );
    const out = recentProjects([sales, marketing, ...many], now);
    expect(RECENT_MAX).toBe(5);
    expect(out.map((p) => p.name)).toEqual(["P0", "P1", "P2", "P3", "P4"]);
    const notLead = { ...sales, viewerIsLead: false };
    expect(recentProjects([notLead, marketing, spring], now)).toEqual([]);
  });

  it("does not count a lead role on the project itself (the creator leads their own project)", () => {
    const own = project(web, "My own", ago(HOUR), { viewerIsLead: true });
    expect(recentProjects([web, own], now)).toEqual([]);
  });

  it("renders the section above Your teams, each row linking to the project page", () => {
    const out = html(
      <TeamsBody
        units={[...ALL, spring]}
        now={now}
        isError={false}
        retrying={false}
        onRetry={() => {}}
        canCreate={false}
        onNewTeam={() => {}}
        query=""
        onQueryChange={() => {}}
      />,
    );
    expect(out).toContain('data-testid="team-group-recent"');
    expect(out).toMatch(/<h2[^>]*id="teams-recent"[^>]*>New in your teams<\/h2>/);
    expect(out.indexOf("New in your teams")).toBeLessThan(out.indexOf("Your teams<"));
    expect(out).toContain(`href="/work-zone/projects/${spring.id}"`);
    expect(text(out)).toContain("Spring campaign · Marketing · 2 hours ago");
    expect(out).toContain('data-testid="recent-project-row"');
    // A long project name truncates inside the card instead of widening it past a 390 px screen.
    expect(out).toMatch(/data-testid="team-group-recent"[^>]*class="[^"]*grid-cols-\[minmax\(0,1fr\)\]/);
  });

  it("is absent when nothing is recent", () => {
    const out = html(
      <TeamsBody
        units={ALL}
        now={now}
        isError={false}
        retrying={false}
        onRetry={() => {}}
        canCreate={false}
        onNewTeam={() => {}}
        query=""
        onQueryChange={() => {}}
      />,
    );
    expect(out).not.toContain("team-group-recent");
    expect(out).not.toContain("New in your teams");
  });
});
