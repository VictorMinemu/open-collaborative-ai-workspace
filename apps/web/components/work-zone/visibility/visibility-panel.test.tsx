import { AudiencePeople, type WorkSessionVisibilityView, type WorkspaceBridge } from "@ocw/contracts";
import { QueryClient } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import * as config from "@/lib/config";
import { queryKeys } from "@/lib/queries";
import { createAudienceUndo, createVisibilityWriter, visKeys } from "@/lib/visibility-queries";
import { resetSessionRights, workSessionScope, wzKeys } from "@/lib/workzone-queries";
import {
  loseAccessOnChange,
  modelFromDraft,
  modelFromView,
  PanelBody,
  type PanelBodyProps,
} from "./visibility-panel";

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: unknown } & Record<string, unknown>) => (
    <a href={href} {...(rest as object)}>
      {children as never}
    </a>
  ),
}));

/**
 * The visibility panel (07.9-10, UI-SPEC §1.2–1.6, D-04, D-07, D-11, D-12): static markup from fixture API views. The
 * panel words what the API answered and never decides who can see the session or who may change it.
 */

const ANA = "01a11635-d6e7-7c87-9f17-0000000000a1";
const LEO = "01a11635-d6e7-7c87-9f17-0000000000a2";
const PIA = "01a11635-d6e7-7c87-9f17-0000000000a3";
const UNIT = "01a11635-d6e7-7c87-9f17-0000000000e1";
const WEB = "01a11635-d6e7-7c87-9f17-0000000000d1";
const OPS = "01a11635-d6e7-7c87-9f17-0000000000d2";

const person = (userId: string, name: string) => ({ userId, name, avatarUrl: null });

const view = (over: Partial<WorkSessionVisibilityView> = {}): WorkSessionVisibilityView => ({
  kind: "project",
  projectDefault: "project",
  project: { kind: "team", id: UNIT, name: "Customer portal" },
  owner: { userId: ANA, name: "Ana Ruiz" },
  teams: [{ id: WEB, name: "Web", kind: "team", memberCount: 8, selected: false, active: true }],
  people: [],
  viewers: {
    count: 12,
    people: [
      { ...person(ANA, "Ana Ruiz"), reason: "owner", via: null },
      { ...person(LEO, "Leo Park"), reason: "member", via: null },
      { ...person(PIA, "Pia Gómez"), reason: "team", via: { id: WEB, name: "Web" } },
    ],
    more: 0,
  },
  alwaysVisible: { admins: true, deviceOwner: null },
  viewerCan: { change: true },
  viewerState: null,
  ...over,
});

const noop = () => Promise.resolve(true);

function render(model: PanelBodyProps["model"], over: Partial<PanelBodyProps> = {}): string {
  return renderToStaticMarkup(
    <PanelBody
      model={model}
      surface="inline"
      apply={noop}
      search={{ q: "", onQuery: () => undefined, results: undefined, searching: false }}
      announce=""
      {...over}
    />,
  );
}

const count = (html: string, needle: string) => html.split(needle).length - 1;

describe("editable panel", () => {
  it("shows the four choices as radios in a fieldset, with Default on the project's default", () => {
    const html = render(modelFromView(view(), ANA, null));
    expect(html).toContain('data-testid="visibility-panel"');
    expect(html).toContain('data-editable="true"');
    expect(html).toMatch(/<fieldset[^>]*>\s*<legend class="sr-only">Who can see this session<\/legend>/);
    for (const kind of ["owner", "project", "teams", "people"])
      expect(html).toContain(`data-testid="visibility-option-${kind}"`);
    expect(count(html, 'type="radio"')).toBe(4);
    expect(html).toContain("Only me");
    expect(html).toContain("Everyone in Customer portal · 12 people");
    expect(html).toContain("Choose from Customer portal&#x27;s teams");
    expect(count(html, ">Default<")).toBe(1);
    expect(html).toMatch(/data-testid="visibility-option-project"[\s\S]*?>Default</);
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).not.toContain("visibility-readonly-note");
  });

  it("marks Only me as the default when the project's switch is off", () => {
    const html = render(modelFromView(view({ kind: "owner", projectDefault: "owner" }), ANA, null));
    expect(html).toMatch(/data-testid="visibility-option-owner"[\s\S]*?>Default</);
    expect(html).toMatch(/<input type="radio"[^>]*checked=""[^>]*value="owner"/);
  });

  it("names the owner for an editor who is not the owner", () => {
    const html = render(modelFromView(view(), LEO, null));
    expect(html).toContain("Only Ana Ruiz");
    expect(html).toContain("Just Ana Ruiz.");
  });
});

describe("read-only panel (§1.4)", () => {
  it("shows only the current choice, its names and who may change it, with no radio", () => {
    const v = view({
      kind: "teams",
      teams: [
        { id: WEB, name: "Web", kind: "team", memberCount: 8, selected: true, active: true },
        { id: OPS, name: "Ops", kind: "team", memberCount: 3, selected: true, active: true },
      ],
      viewerCan: { change: false },
    });
    const html = render(modelFromView(v, LEO, null));
    expect(html).toContain('data-editable="false"');
    expect(html).not.toContain('type="radio"');
    expect(html).toContain('data-testid="visibility-current"');
    expect(html).toContain("Web, Ops");
    expect(html).toContain('data-testid="visibility-readonly-note"');
    expect(html).toContain("Only Ana Ruiz, project leads and admins can change this.");
  });

  it("tells a creator who left the project why they can't change it (D-12)", () => {
    const v = view({ viewerCan: { change: false }, viewerState: "left_project" });
    const html = render(modelFromView(v, ANA, null));
    expect(html).toContain("You left Customer portal, so you can&#x27;t change this.");
  });
});

describe("the hidden form: a project the viewer can't open (07.10-07, HI-01)", () => {
  const hidden = (over: Partial<WorkSessionVisibilityView> = {}) =>
    view({
      kind: "teams",
      projectDefault: null,
      project: { kind: "hidden" },
      teams: [],
      people: [],
      viewers: {
        count: 3,
        people: [
          { ...person(ANA, "Ana Ruiz"), reason: "owner", via: null },
          { ...person(LEO, "Leo Park"), reason: "device_owner", via: null },
          { ...person(PIA, "Pia Gómez"), reason: "team", via: null },
        ],
        more: 0,
      },
      alwaysVisible: {
        admins: true,
        deviceOwner: { userId: LEO, firstName: "Leo", deviceName: "Leo's Mac", isViewer: true },
      },
      viewerCan: { change: false },
      ...over,
    });

  it("is read-only and says the session is linked to a project the viewer can't open, naming none", () => {
    const html = render(modelFromView(hidden(), LEO, null), { initialSeeAll: true });
    expect(html).toContain('data-editable="false"');
    expect(html).not.toContain('type="radio"');
    expect(html).toContain('data-testid="visibility-readonly-note"');
    expect(html).toContain("Linked to a project you can&#x27;t open.");
    // Teams with no team listed is still "3 people can see this", never "Only Ana Ruiz".
    expect(html).toContain("3 people can see this");
    expect(html).toContain("Admins and you can always see it: it runs on Leo&#x27;s Mac.");
    expect(html).toContain("Through a team");
    expect(html).not.toContain("/work-zone/projects/");
    expect(html).not.toContain("Customer portal");
    expect(html).not.toContain("Everyone in </");
  });

  it("words a whole-project audience without a project name", () => {
    const html = render(modelFromView(hidden({ kind: "project" }), LEO, null));
    expect(html).toContain("Everyone in a project you can&#x27;t open · 3 people");
  });

  it("stays read-only even if the API ever said the viewer may change it", () => {
    const html = render(modelFromView(hidden({ viewerCan: { change: true } }), LEO, null));
    expect(html).toContain('data-editable="false"');
    expect(html).not.toContain('type="radio"');
  });
});

describe("empty states", () => {
  it("disables Teams on a personal project and names the folder (U-9)", () => {
    const v = view({
      projectDefault: null,
      project: { kind: "personal", deviceName: "Ana's MacBook", name: "scratch" },
      teams: [],
      viewers: { count: 3, people: [], more: 0 },
    });
    const html = render(modelFromView(v, ANA, null));
    expect(html).toMatch(/<input type="radio" disabled=""[^>]*value="teams"/);
    expect(html).toContain("Personal projects have no teams");
    expect(html).toContain("Everyone who can use scratch · 3 people");
    expect(html).toContain("Choose people who can use scratch");
    expect(html).toMatch(/data-testid="visibility-option-project"[\s\S]*?>Default</);
  });

  it("leads the owner of a personal project to sharing it (ADR-0127); nobody else", () => {
    const v = view({
      projectDefault: null,
      project: { kind: "personal", deviceName: "Ana's MacBook", name: "scratch" },
      teams: [],
    });
    const own = render(modelFromView(v, ANA, null, true, true), { onShareProject: () => undefined });
    expect(own).toContain("Share the project to add a team");
    expect(own).toMatch(/<button[^>]*>(<span[^>]*>)?Share scratch…/);
    expect(render(modelFromView(v, LEO, null))).not.toContain("Share scratch…");
    expect(render(modelFromView(view(), ANA, null), { onShareProject: () => undefined })).not.toContain(
      "Share C",
    );
  });

  it("disables Teams on a team project without teams; editors get Add teams (UI-SPEC § 8)", () => {
    const v = view({ teams: [] });
    const editor = render(modelFromView(v, ANA, null));
    expect(editor).toContain("Customer portal has no teams yet");
    expect(editor).toContain(`href="/work-zone/projects/${UNIT}?tab=settings"`);
    expect(editor).toContain(">Add teams<");
    expect(editor).not.toContain("Assign teams");
    const reader = render(modelFromView({ ...v, viewerCan: { change: false } }, LEO, null));
    expect(reader).not.toContain("Add teams");
  });
});

describe("pickers and entries outside the project (§1.3, §1.5)", () => {
  it("lists the project's teams with their size, and a team no longer assigned as inactive", () => {
    const v = view({
      kind: "teams",
      teams: [
        { id: WEB, name: "Web", kind: "team", memberCount: 8, selected: true, active: true },
        { id: OPS, name: "Ops", kind: "department", memberCount: 1, selected: true, active: false },
      ],
    });
    const html = render(modelFromView(v, ANA, null));
    expect(html).toContain('data-testid="team-picker"');
    expect(html).toContain(`data-testid="team-option-${WEB}"`);
    expect(html).toContain("8 people");
    expect(html).toMatch(
      /data-testid="visibility-inactive"[\s\S]*?Ops[\s\S]*?No longer assigned to Customer portal/,
    );
    expect(html).toContain('aria-label="Remove Ops"');
    expect(html).not.toContain("Pick at least one team.");
  });

  it("shows the owner first, the chosen people with Remove, a person who left as inactive, and the search", () => {
    const v = view({
      kind: "people",
      people: [
        { ...person(LEO, "Leo Park"), active: true },
        { ...person(PIA, "Pia Gómez"), active: false },
      ],
    });
    const html = render(modelFromView(v, ANA, null), {
      search: {
        q: "zed",
        onQuery: () => undefined,
        results: [],
        searching: false,
      },
    });
    expect(html).toContain('data-testid="people-picker"');
    expect(html).toMatch(/Ana Ruiz \(you\)[\s\S]*?Owner/);
    expect(html).toContain(`data-testid="people-remove-${LEO}"`);
    expect(html).toContain('aria-label="Remove Leo Park"');
    expect(html).toMatch(/data-testid="visibility-inactive"[\s\S]*?Pia Gómez[\s\S]*?Left Customer portal/);
    expect(html).toContain('data-testid="people-input"');
    expect(html).toContain('role="combobox"');
    expect(html).toContain('aria-label="Add people in Customer portal"');
  });

  it("says who may be picked when the search finds nobody", () => {
    const v = view({ kind: "people", people: [{ ...person(LEO, "Leo Park"), active: true }] });
    const html = render(modelFromView(v, ANA, null), {
      search: { q: "zed", onQuery: () => undefined, results: [], searching: false },
      initialSearchOpen: true,
    });
    expect(html).toContain("No one in Customer portal matches “zed”.");
  });

  it("lists matching people inline as options", () => {
    const v = view({ kind: "people", people: [{ ...person(LEO, "Leo Park"), active: true }] });
    const html = render(modelFromView(v, ANA, null), {
      search: { q: "pi", onQuery: () => undefined, results: [person(PIA, "Pia Gómez")], searching: false },
      initialSearchOpen: true,
    });
    expect(html).toContain('role="listbox"');
    expect(html).toContain(`data-testid="people-option-${PIA}"`);
  });
});

describe("colleagues without the project (ADR-0205)", () => {
  const personal = view({
    kind: "people",
    projectDefault: null,
    project: { kind: "personal", deviceName: "Ana's MacBook", name: "Garden app" },
    teams: [],
  });
  const search = (over: Partial<PanelBodyProps["search"]>): PanelBodyProps["search"] => ({
    q: "pia",
    onQuery: () => undefined,
    results: [],
    searching: false,
    outside: [{ ...person(PIA, "Pia Gómez"), canOpen: true }],
    share: { kind: "folder" },
    ...over,
  });
  const draw = (over: Partial<PanelBodyProps["search"]>, v = personal, props: Partial<PanelBodyProps> = {}) =>
    render(modelFromView(v, ANA, null, true, true), {
      search: search(over),
      initialSearchOpen: true,
      ...props,
    });

  it("finds them on the owner's own project, with a note, never as no one", () => {
    const html = draw({});
    expect(html).toContain(`data-testid="people-option-${PIA}"`);
    expect(html).toContain("Can&#x27;t use this project yet");
    expect(html).not.toContain("No one");
    expect(html).toContain('aria-label="Add people by name or email"');
    expect(html).toContain("Choose people by name");
  });

  it("keeps the people who have it first and without a note", () => {
    const html = draw({ results: [person(LEO, "Leo Park")] });
    expect(html.indexOf(`people-option-${LEO}`)).toBeLessThan(html.indexOf(`people-option-${PIA}`));
    expect(count(html, "Can&#x27;t use this project yet")).toBe(1);
  });

  it("asks before sharing, with exactly what they get; picking alone shares nothing", () => {
    const html = draw({}, personal, { initialSharing: person(PIA, "Pia Gómez") });
    expect(html).toContain("Share Garden app with Pia Gómez?");
    expect(html).toContain("other sessions, earlier ones too");
    expect(html).toContain("files on Ana&#x27;s MacBook");
    expect(html).toContain("Nothing else on Ana&#x27;s MacBook is shared.");
    expect(html).toContain(">Share project and session<");
    expect(html).not.toContain('role="listbox"');
  });

  it("shows someone who could not open it anyway, but not as a choice", () => {
    const html = draw({ outside: [{ ...person(PIA, "Pia Gómez"), canOpen: false }] });
    expect(html).not.toContain(`people-option-${PIA}`);
    expect(html).toContain(`people-outside-${PIA}`);
    expect(html).toContain("Can&#x27;t use Work Zone. Ask an admin");
  });

  it("says who can share it when the viewer can't", () => {
    const html = draw({ share: { kind: "device_owner", name: "Leo Park" } });
    expect(html).not.toContain(`people-option-${PIA}`);
    expect(html).toContain(
      "Only people who can use Garden app can open this session. Leo Park can share it: it&#x27;s on their computer.",
    );
  });

  it("says who adds people to a team project, with its page only for who may", () => {
    const team = view({ kind: "people" });
    const share = { kind: "team" as const, leads: ["Leo Park"], canAdd: false };
    const asked = draw({ share }, team);
    expect(asked).toContain(
      "Only people in Customer portal can open this session. Leo Park or an admin can add them.",
    );
    expect(asked).not.toContain(`href="/work-zone/projects/${UNIT}"`);
    const own = draw({ share: { ...share, canAdd: true } }, team);
    expect(own).toContain("Add them to the project first.");
    expect(own).toContain(`href="/work-zone/projects/${UNIT}"`);
  });

  it("says nobody matches only when nobody in the organization does", () => {
    expect(draw({ q: "zed", outside: [] })).toContain("No one in your organization matches “zed”.");
  });
});

describe("who can see it (footer, D-11)", () => {
  it("counts people, shows faces and names admins", () => {
    const html = render(modelFromView(view(), ANA, null));
    expect(html).toContain('data-testid="who-can-see"');
    expect(html).toContain('data-count="12"');
    expect(html).toContain("12 people can see this");
    expect(html).toContain("Admins can always see it.");
    expect(html).toContain("See all");
  });

  it("names the device owner when someone else's device runs it", () => {
    const v = view({
      alwaysVisible: {
        admins: true,
        deviceOwner: { userId: PIA, firstName: "Pia", deviceName: "Pia's PC", isViewer: false },
      },
    });
    expect(render(modelFromView(v, ANA, null))).toContain(
      "Admins and Pia can always see it: it runs on Pia&#x27;s PC.",
    );
  });

  it("lists everyone with their reason under See all, including an owner who left (D-12)", () => {
    const v = view({
      viewers: {
        count: 51,
        people: [
          { ...person(ANA, "Ana Ruiz"), reason: "owner_left", via: null },
          { ...person(PIA, "Pia Gómez"), reason: "team", via: { id: WEB, name: "Web" } },
        ],
        more: 1,
      },
    });
    const html = render(modelFromView(v, LEO, null), { initialSeeAll: true });
    expect(html).toContain('data-testid="who-can-see-all"');
    expect(html).toContain("Owner · left Customer portal");
    expect(html).toContain("Through Web");
    expect(html).toContain("and 1 more");
  });
});

describe("draft mode (the new-session dialog, Surface 3)", () => {
  const place = {
    kind: "team" as const,
    unitId: UNIT,
    name: "Customer portal",
    defaultVisibility: "project" as const,
  };

  it("keeps the choice local and shows the preview's count, with no See all", () => {
    const model = modelFromDraft({
      value: { kind: "project" },
      place,
      teams: [{ id: WEB, name: "Web", kind: "team", memberCount: 8 }],
      preview: {
        count: 7,
        people: [person(ANA, "Ana Ruiz")],
        alwaysVisible: { admins: true, deviceOwner: null },
      },
      previewFailed: false,
      viewer: { userId: ANA, name: "Ana Ruiz" },
    });
    const html = render(model);
    expect(html).toContain('data-mode="draft"');
    expect(html).toContain("7 people can see this");
    expect(html).not.toContain("See all");
    expect(html).not.toContain("Undo");
    expect(count(html, 'type="radio"')).toBe(4);
  });

  it("shows — when the preview failed", () => {
    const model = modelFromDraft({
      value: { kind: "owner" },
      place,
      teams: [],
      preview: undefined,
      previewFailed: true,
      viewer: { userId: ANA, name: "Ana Ruiz" },
    });
    const html = render(model);
    expect(html).toContain('data-count=""');
    expect(html).toContain("—");
  });
});

it("never uses the words ACL, grant, audience, scope or visibility rule (N4)", () => {
  const html = [
    render(modelFromView(view(), ANA, null)),
    render(modelFromView(view({ viewerCan: { change: false } }), LEO, null)),
  ]
    .join(" ")
    .replace(/<[^>]*>/g, " ");
  expect(html).not.toMatch(/\b(acl|grant|grants|audience|scope|visibility rule)\b/i);
});

describe("warning an editor who would lose the session (07.9-06 broken-window 4)", () => {
  // Leo is listed as a member in the fixture view: he sees it through the project.
  it("asks someone who sees it through the project before Only the owner or people without themselves", () => {
    expect(loseAccessOnChange(view(), LEO, { kind: "owner" })).toBe(true);
    expect(loseAccessOnChange(view(), LEO, { kind: "people", userIds: [PIA] })).toBe(true);
    expect(loseAccessOnChange(view(), LEO, { kind: "people", userIds: [PIA, LEO] })).toBe(false);
    expect(loseAccessOnChange(view(), LEO, { kind: "project" })).toBe(false);
    expect(loseAccessOnChange(view(), LEO, { kind: "teams", teamIds: [WEB] })).toBe(false);
  });

  it("never asks the owner, the device owner, or someone the API does not list (an admin keeps it)", () => {
    expect(loseAccessOnChange(view(), ANA, { kind: "owner" })).toBe(false);
    const admin = "01a11635-d6e7-7c87-9f17-0000000000a9";
    expect(loseAccessOnChange(view(), admin, { kind: "owner" })).toBe(false);
    const onLeosDevice = view({
      viewers: {
        count: 2,
        people: [{ ...person(LEO, "Leo Park"), reason: "device_owner", via: null }],
        more: 0,
      },
    });
    expect(loseAccessOnChange(onLeosDevice, LEO, { kind: "owner" })).toBe(false);
  });
});

describe("current visibility authority", () => {
  afterEach(() => vi.restoreAllMocks());

  it("withdraws the editor for an explicit detail denial or a departed creator even with a previous editable response", () => {
    const previous = view({ people: [{ ...person(PIA, "Private suggestion"), active: true }] });
    const denied = modelFromView(previous, ANA, null, false);
    const departed = modelFromView({ ...previous, viewerState: "left_project" }, ANA, null, true);
    for (const model of [denied, departed]) {
      const html = render(model, { initialSearchOpen: true });
      expect(html).toContain('data-editable="false"');
      expect(html).not.toContain('type="radio"');
      expect(html).not.toContain("Private suggestion");
      expect(html).not.toContain('role="combobox"');
      expect(html).toContain("12 people can see this");
    }
    expect(render(departed)).toContain("You left Customer portal");
  });

  it("suppresses private entries and team labels in the hidden form even if previously authorized", () => {
    const hidden = view({
      project: { kind: "hidden" },
      kind: "teams",
      teams: [{ id: WEB, name: "Hidden group", kind: "team", selected: true, active: true, memberCount: 5 }],
    });
    const html = render(modelFromView(hidden, LEO, null, true), { initialSeeAll: true });
    expect(html).not.toContain("Hidden group");
    expect(html).not.toContain("Through Web");
    expect(html).not.toContain('type="radio"');
    expect(html).toContain("Through a team");
  });

  const id = "01a11635-d6e7-7c87-9f17-0000000000ab";
  const detail = { session: { id, createdBy: ANA, projectId: UNIT }, viewerCan: ["work_session.visibility"] };
  const allowed = view();
  const response = (visibility = allowed) => ({ visibility, removedCount: 1, removedNames: ["Old name"] });
  function setup(sessionId = "login") {
    const qc = new QueryClient();
    qc.setQueryData(queryKeys.me, { user: { id: ANA }, organization: { id: WEB }, sessionId });
    qc.setQueryData(wzKeys.session(id), detail);
    qc.setQueryData(visKeys.view(id), allowed);
    const scope = workSessionScope(qc, id);
    return { qc, scope, update: createVisibilityWriter(qc, scope) };
  }

  it("uses the installed Share transport for search, save and a freshly checked Undo", async () => {
    const viewer = { sessionId: crypto.randomUUID(), userId: ANA, organizationId: WEB };
    const { qc, update } = setup(viewer.sessionId);
    const request = vi.fn<WorkspaceBridge["request"]>();
    vi.spyOn(config, "getRuntimeConfig").mockReturnValue({
      apiUrl: "ocw-app://workspace",
      wsUrl: "ocw-app://workspace/ws",
      workspace: { viewer, request, socket: vi.fn(), subscribe: vi.fn() },
    });
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected web request"));
    const path = `/api/v1/work-sessions/${id}/visibility`;
    const pia = person(PIA, "Pia Gómez");
    const people = `${path}/people?q=${encodeURIComponent(pia.name)}`;
    const selection = { kind: "people" as const, userIds: [PIA] };
    const shared = view({ kind: "people", people: [{ ...pia, active: true }] });
    const narrowed = view({ kind: "owner" });
    const denied = view({ ...shared, viewerCan: { change: false } });
    for (const data of [
      { people: [pia] },
      response(shared),
      response(narrowed),
      narrowed,
      response(shared),
      denied,
    ])
      request.mockResolvedValueOnce({ status: 200, data });
    await expect(api.get(people, { schema: AudiencePeople })).resolves.toEqual({ people: [pia] });
    await expect(update(selection)).resolves.toEqual(response(shared));
    await expect(update({ kind: "owner" })).resolves.toEqual(response(narrowed));
    await expect(update(selection, narrowed)).resolves.toEqual(response(shared));
    await expect(update({ kind: "owner" }, shared)).resolves.toBeNull();
    expect(qc.getQueryData(visKeys.view(id))).toEqual(denied);
    const read = { method: "GET", viewer, path };
    const put = { method: "PUT", viewer, path, contentType: "application/json" };
    expect(request.mock.calls.map(([input]) => input)).toEqual([
      { ...read, path: people },
      { ...put, body: selection },
      { ...put, body: { kind: "owner" } },
      read,
      { ...put, body: selection },
      read,
    ]);
    expect(fetch).not.toHaveBeenCalled();
    qc.clear();
  });

  it("checks the live server decisions before each send, including the protected device owner", async () => {
    const { qc, update } = setup();
    const put = vi.spyOn(api, "put").mockResolvedValue(response());
    for (const override of [
      { viewerCan: [] },
      { viewerState: "left_project" },
      { rightsPending: true },
      { session: { ...detail.session, id: WEB } },
      { session: { ...detail.session, createdBy: PIA } },
      { session: { ...detail.session, teamProjectHidden: true } },
      { session: { ...detail.session, scratch: {} } },
    ]) {
      qc.setQueryData(wzKeys.session(id), { ...detail, ...override });
      await expect(update({ kind: "owner" })).resolves.toBeNull();
    }
    qc.setQueryData(wzKeys.session(id), detail);
    qc.setQueryData(
      visKeys.view(id),
      view({
        viewerCan: { change: false },
        alwaysVisible: {
          admins: true,
          deviceOwner: { userId: ANA, firstName: "Ana", deviceName: "Desktop", isViewer: true },
        },
      }),
    );
    await expect(update({ kind: "owner" })).resolves.toBeNull();
    expect(put).not.toHaveBeenCalled();
    qc.clear();
  });

  it("cancels the pending send and discards an old reply without touching a newer scope", async () => {
    const { qc, update, scope } = setup();
    const late = Promise.withResolvers<ReturnType<typeof response>>();
    const nextView = view({ kind: "owner" });
    const put = vi
      .spyOn(api, "put")
      .mockImplementationOnce(() => late.promise)
      .mockResolvedValue(response(nextView));
    const first = update({ kind: "owner" });
    await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    const queued = update({ kind: "project" });
    resetSessionRights(qc, id, "refresh");
    expect(scope.signal.aborted).toBe(true);
    expect(put.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    qc.setQueryData(wzKeys.session(id), detail);
    qc.setQueryData(visKeys.view(id), allowed);
    const current = createVisibilityWriter(qc, workSessionScope(qc, id));
    await expect(current({ kind: "owner" })).resolves.toMatchObject({ visibility: nextView });
    late.resolve(response());
    await expect(first).resolves.toBeNull();
    await expect(queued).resolves.toBeNull();
    expect(put).toHaveBeenCalledTimes(2);
    expect(qc.getQueryData(visKeys.view(id))).toEqual(nextView);
    qc.clear();
  });

  it("drops a late success after a denial even if the socket stays open", async () => {
    const { qc, update } = setup();
    const late = Promise.withResolvers<ReturnType<typeof response>>();
    const put = vi.spyOn(api, "put").mockImplementationOnce(() => late.promise);
    const pending = update({ kind: "owner" });
    await vi.waitFor(() => expect(put).toHaveBeenCalledOnce());
    const denied = view({ viewerCan: { change: false } });
    qc.setQueryData(visKeys.view(id), denied);
    late.resolve(response());
    await expect(pending).resolves.toBeNull();
    expect(qc.getQueryData(visKeys.view(id))).toEqual(denied);
    qc.clear();
  });

  it("checks Undo again when a different audience arrived during the confirmation read", async () => {
    const { qc, update } = setup();
    const held = Promise.withResolvers<WorkSessionVisibilityView>();
    const get = vi.spyOn(api, "get").mockImplementationOnce(() => held.promise);
    const put = vi.spyOn(api, "put").mockResolvedValue(response());
    const pending = update({ kind: "owner" }, allowed);
    await vi.waitFor(() => expect(get).toHaveBeenCalledOnce());
    const newer = view({ kind: "people", people: [{ ...person(PIA, "Pia"), active: true }] });
    qc.setQueryData(visKeys.view(id), newer);
    held.resolve(allowed);
    await expect(pending).resolves.toBeNull();
    expect(put).not.toHaveBeenCalled();
    expect(qc.getQueryData(visKeys.view(id))).toEqual(newer);
    qc.clear();
  });

  it("binds Undo to fresh decisions after a scope refresh and never uses the previous writer", async () => {
    const { qc, scope } = setup();
    const show = vi.fn();
    const hide = vi.fn();
    const undo = createAudienceUndo(qc, scope);
    const oldWrite = vi.fn();
    const fresh = vi.fn();
    undo.sync("allowed", 100, oldWrite);
    undo.offer(allowed, show, hide, 100);
    resetSessionRights(qc, id, "refresh");
    expect(scope.signal.reason).toBe("refresh");
    undo.sync("checking", 150);
    expect(undo.active()).toBe(true);
    expect(hide).toHaveBeenCalledOnce();
    const next = workSessionScope(qc, id);
    expect(next).not.toBe(scope);
    undo.sync("checking", 200, fresh);
    expect(undo.active()).toBe(true);
    qc.setQueryData(wzKeys.session(id), detail);
    qc.setQueryData(visKeys.view(id), allowed);
    undo.sync("allowed", 300, fresh);
    expect(show).toHaveBeenCalledTimes(2);
    const claim = undo.take(show.mock.calls[1]?.[1], 400);
    expect(claim?.scope).toBe(next);
    expect(claim?.update).toBe(fresh);
    expect(undo.take(show.mock.calls[1]?.[1], 450)).toBeNull();
    expect(oldWrite).not.toHaveBeenCalled();
    qc.clear();
  });

  it("temporarily replaces the same notice during a refresh and dismisses it only on a final loss", () => {
    const { qc, scope } = setup();
    const show = vi.fn(),
      suspend = vi.fn(),
      dismiss = vi.fn();
    const undo = createAudienceUndo(qc, scope);
    undo.sync("allowed");
    undo.offer(allowed, show, dismiss, 100, suspend);
    undo.sync("checking", 200);
    undo.sync("checking", 225);
    expect(suspend).toHaveBeenCalledOnce();
    expect(dismiss).not.toHaveBeenCalled();
    undo.sync("allowed", 300);
    expect(show).toHaveBeenLastCalledWith(7800, expect.any(Function));
    undo.sync("checking", 350);
    undo.sync("denied", 400);
    expect(suspend).toHaveBeenCalledTimes(2);
    expect(dismiss).toHaveBeenCalledOnce();
    expect(undo.active()).toBe(false);
    qc.clear();
  });

  it("waits for the new audience when the editor detail returns first, even after the panel closes", () => {
    const { qc, scope } = setup();
    const show = vi.fn(),
      hide = vi.fn(),
      fresh = vi.fn();
    const undo = createAudienceUndo(qc, scope);
    undo.sync("allowed", 100, vi.fn());
    undo.offer(allowed, show, hide, 100);
    resetSessionRights(qc, id, "refresh");
    undo.sync("checking", 125);
    qc.setQueryData(wzKeys.session(id), detail);
    undo.sync("allowed", 200, fresh);
    expect(undo.active()).toBe(true);
    expect(show).toHaveBeenCalledOnce();
    expect(undo.take(show.mock.calls[0]?.[1], 225)).toBeNull();
    qc.setQueryData(visKeys.view(id), allowed);
    undo.sync("allowed", 300, fresh);
    expect(show).toHaveBeenCalledTimes(2);
    expect(show).toHaveBeenLastCalledWith(7800, expect.any(Function));
    expect(undo.take(show.mock.calls[1]?.[1], 400)?.update).toBe(fresh);
    qc.clear();
  });

  it("hides Undo during the editor's own live refresh and resumes only the remaining time", () => {
    const { qc, scope } = setup();
    const show = vi.fn();
    const hide = vi.fn();
    const undo = createAudienceUndo(qc, scope);
    undo.sync("allowed");
    undo.offer(allowed, show, hide, 100);
    expect(show).toHaveBeenCalledWith(8000, expect.any(Function));
    const dismissOld = show.mock.calls[0]?.[1] as () => void;
    undo.sync("checking", 200);
    expect(hide).toHaveBeenCalledOnce();
    expect(undo.active()).toBe(true);
    undo.sync("allowed", 400);
    expect(show).toHaveBeenLastCalledWith(7700, expect.any(Function));
    dismissOld();
    expect(undo.active()).toBe(true);
    undo.sync("checking", 500);
    undo.sync("allowed", 8100);
    expect(undo.active()).toBe(false);
    expect(show).toHaveBeenCalledTimes(2);
    qc.clear();
  });

  it("never revives a private Undo after denial, a different audience, removal or a login change", () => {
    for (const reason of ["denied", "audience", "removed", "login", "owner"]) {
      const { qc, scope } = setup();
      const undo = createAudienceUndo(qc, scope);
      const show = vi.fn();
      const hide = vi.fn();
      undo.sync("allowed");
      undo.offer(allowed, show, hide);
      undo.sync("checking");
      if (reason === "denied") undo.sync("denied");
      if (reason === "audience") qc.setQueryData(visKeys.view(id), view({ kind: "owner" }));
      if (reason === "removed") resetSessionRights(qc, id, "removed");
      if (reason === "login") qc.setQueryData(queryKeys.me, { user: { id: PIA }, organization: { id: WEB } });
      if (reason === "owner")
        qc.setQueryData(wzKeys.session(id), { ...detail, session: { ...detail.session, createdBy: PIA } });
      undo.sync("allowed");
      expect(undo.active(), reason).toBe(false);
      expect(show).toHaveBeenCalledOnce();
      expect(hide).toHaveBeenCalledOnce();
      qc.clear();
    }
  });

  it("allows a fresh Undo to restore the previous audience in one write", async () => {
    const { qc, scope, update } = setup();
    const narrowed = view({ kind: "owner" });
    qc.setQueryData(visKeys.view(id), narrowed);
    vi.spyOn(api, "get").mockResolvedValue(narrowed);
    const put = vi.spyOn(api, "put").mockResolvedValue(response());
    await expect(update({ kind: "project" }, narrowed)).resolves.toMatchObject({ visibility: allowed });
    expect(put).toHaveBeenCalledOnce();
    expect(put.mock.calls[0]?.[1]?.body).toEqual({ kind: "project" });
    expect(put.mock.calls[0]?.[1]?.signal).toBe(scope.signal);
    expect(qc.getQueryData(visKeys.view(id))).toEqual(allowed);
    qc.clear();
  });

  it("refuses Undo if a fresh audience no longer matches, or the previous viewer returned with a new login", async () => {
    const { qc, update } = setup();
    const get = vi.spyOn(api, "get").mockResolvedValue(view({ kind: "owner" }));
    const put = vi.spyOn(api, "put").mockResolvedValue(response());
    await expect(update({ kind: "owner" }, allowed)).resolves.toBeNull();
    expect(get).toHaveBeenCalledOnce();
    qc.setQueryData(queryKeys.me, { user: { id: ANA }, organization: { id: WEB }, sessionId: "replacement" });
    qc.setQueryData(wzKeys.session(id), detail);
    qc.setQueryData(visKeys.view(id), allowed);
    await expect(update({ kind: "owner" }, allowed)).resolves.toBeNull();
    expect(get).toHaveBeenCalledOnce();
    expect(put).not.toHaveBeenCalled();
    qc.clear();
  });
});
