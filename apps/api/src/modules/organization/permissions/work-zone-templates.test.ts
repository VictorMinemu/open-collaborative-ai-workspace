import { WORK_SESSION_GRAINS as G, type Permission, type WorkSessionTemplate } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { orgResource, workSessionResource } from "./policy";
import {
  decide,
  type PrincipalFacts,
  type ResourceFacts,
  type RuleFact,
  resolveEffectivePermissions,
} from "./resolve";

const project = ["dept", "team", "project"];
const owner: PrincipalFacts = {
  kind: "user",
  id: "owner",
  orgRole: "admin",
  deactivated: false,
  memberUnitPaths: [project],
  leadOfUnitIds: new Set(["dept"]),
};

function session(
  principal: PrincipalFacts,
  sessionTemplate?: WorkSessionTemplate,
  overrides: Partial<Parameters<typeof workSessionResource>[0]> = {},
) {
  return workSessionResource(
    {
      createdBy: owner.id,
      deviceOwnerUserId: owner.id,
      deviceRevoked: false,
      unitPath: project,
      access: ["viewer"],
      sessionTemplate,
      ...overrides,
    },
    principal.kind === "user" ? principal.id : null,
  );
}

function rule(permission: string, patch: Partial<RuleFact> = {}): RuleFact {
  return {
    id: permission,
    scopeUnitId: null,
    subjectKind: "user",
    subjectId: owner.id,
    tool: null,
    pathPrefix: null,
    permission,
    effect: "allow",
    ...patch,
  };
}

const management = [
  "work_session.interrupt",
  "work_session.configure",
  "work_session.archive",
  "work_session.visibility",
] as const;

describe("explicit session ceilings", () => {
  it("restricts a Viewer even when the reader is an administrator, lead, device owner and creator", () => {
    const unrestricted = session(owner);
    const viewer = session(owner, "viewer");
    const rules = [rule("work_session.*")];
    expect(decide(owner, viewer, rules, "work_session.read").allowed).toBe(true);
    for (const permission of ["work_session.prompt", "work_session.approve", ...management] as const) {
      expect(decide(owner, unrestricted, rules, permission).allowed, permission).toBe(true);
      expect(decide(owner, viewer, rules, permission), permission).toEqual({
        allowed: false,
        denial: { permission, layer: "resource", reason: "session_template" },
      });
    }
  });

  it("keeps the ordinary viewer relation distinct from an assigned Viewer template", () => {
    const member = { ...owner, id: "member", orgRole: "standard" as const, leadOfUnitIds: new Set<string>() };
    const ordinary = session(member);
    expect(decide(member, ordinary, [], "work_session.prompt").allowed).toBe(true);
    expect(decide(member, session(member, "viewer"), [], "work_session.prompt").allowed).toBe(false);
    const hidden = session(member, "viewer", { access: [] });
    expect(decide(member, hidden, [], "work_session.read").denial?.reason).toBe("not_in_audience");
    expect(
      decide(member, { ...orgResource(), sessionTemplate: "viewer" }, [], "work_session.prompt").allowed,
    ).toBe(true);
  });
});

// Independent expectations for all 60 cells, including explicitly granted download for a collaborator.
const expected = {
  owner: [
    "VIEW",
    "COMMENT",
    "PROMPT",
    "STEER",
    "QUEUE",
    "REORDER_QUEUE",
    "CANCEL",
    "APPROVE",
    "FILES_VIEW",
    "FILES_REQUEST",
    "FILES_DOWNLOAD",
    "FILES_SHARE",
    "DIFF_VIEW",
    "TERMINAL_VIEW",
    "FULL_CONTROL",
  ],
  collaborator: [
    "VIEW",
    "COMMENT",
    "PROMPT",
    "STEER",
    "QUEUE",
    "FILES_VIEW",
    "FILES_REQUEST",
    "FILES_DOWNLOAD",
    "DIFF_VIEW",
  ],
  reviewer: ["VIEW", "COMMENT", "FILES_VIEW", "DIFF_VIEW"],
  viewer: ["VIEW"],
} satisfies Record<WorkSessionTemplate, (keyof typeof G)[]>;

const alex: PrincipalFacts = {
  ...owner,
  id: "alex",
  orgRole: "standard",
  leadOfUnitIds: new Set(),
};
const agent: PrincipalFacts = {
  ...alex,
  id: "agent",
  kind: "agent",
  orgRole: null,
  memberUnitPaths: [],
};
const sessionId = "0190d5e2-7c3a-7cc2-9d2e-6a1b2c3d4001";
const fileId = "0190d5e2-7c3a-7cc2-9d2e-6a1b2c3d4002";
const otherId = "0190d5e2-7c3a-7cc2-9d2e-6a1b2c3d4003";

function grant(who: PrincipalFacts, permission: Permission): RuleFact {
  return rule(permission, {
    id: `${who.id}-${permission}`,
    subjectKind: who.kind === "agent" ? "agent" : "user",
    subjectId: who.id,
    scopeUnitId: "project",
  });
}

const grants = (who: PrincipalFacts) => Object.values(G).map((permission) => grant(who, permission));
const deny = (permission: string, patch: Partial<RuleFact> = {}) =>
  rule(permission, { id: "deny", subjectKind: "everyone", subjectId: null, effect: "deny", ...patch });

function liveFile(who: PrincipalFacts) {
  return {
    sessionId,
    fileId,
    principalKind: who.kind === "agent" ? "agent" : "user",
    principalId: who.id,
    activeMember: true,
    access: who.id === owner.id ? "owner" : "share",
    downloadRuleId: grant(who, G.FILES_DOWNLOAD).id,
  } as const;
}

const withFile = (who: PrincipalFacts, template: WorkSessionTemplate) =>
  session(who, template, { sessionId, fileId, sessionFile: liveFile(who) });

describe("PRD §29 and Scenario A", () => {
  it("lets Alex queue and download the same permitted file as its owner without granting management", () => {
    const file = withFile(alex, "collaborator");
    const narrow = [G.QUEUE, G.FILES_VIEW, G.FILES_DOWNLOAD].map((permission) => grant(alex, permission));
    const held = resolveEffectivePermissions(alex, file, narrow).permissions;
    for (const action of [G.VIEW, G.PROMPT, G.QUEUE, G.FILES_VIEW, G.FILES_DOWNLOAD])
      expect(held.has(action), action).toBe(true);
    for (const action of [...management, G.APPROVE, G.FULL_CONTROL, G.FILES_SHARE])
      expect(held.has(action), action).toBe(false);
    expect(decide(owner, withFile(owner, "owner"), grants(owner), G.FILES_DOWNLOAD).allowed).toBe(true);
    expect(decide(alex, file, [], G.FILES_DOWNLOAD).allowed).toBe(false);
  });

  it("requires the exact named grant on the current file and a live viewer decision", () => {
    const file = withFile(alex, "collaborator");
    const allow = grant(alex, G.FILES_DOWNLOAD);
    const view = grant(alex, G.FILES_VIEW);
    const check = (resource: ResourceFacts, rows: RuleFact[] = [allow, view], p = alex) =>
      decide(p, resource, rows, G.FILES_DOWNLOAD).allowed;
    expect(check(file)).toBe(true);
    expect(check(file, [view])).toBe(false);
    expect(check(file, [allow])).toBe(false);
    for (const patch of [
      { permission: "work_session.*" },
      { id: "other" },
      { subjectKind: "role", subjectId: "standard" },
      { subjectKind: "everyone", subjectId: null },
      { subjectId: owner.id },
      { scopeUnitId: "unrelated" },
      { tool: "other" },
    ] as const)
      expect(check(file, [view, { ...allow, ...patch }])).toBe(false);

    for (const patch of [
      { sessionId: otherId },
      { fileId: otherId },
      { sessionFile: undefined },
      { fileId: undefined },
      { relations: new Set<never>() },
      { state: new Set(["device_revoked"] as const) },
    ])
      expect(check({ ...file, ...patch })).toBe(false);
    for (const patch of [
      { principalId: owner.id },
      { principalKind: "agent" },
      { fileId: otherId },
      { sessionId: otherId },
      { access: null },
      { activeMember: false },
      { downloadRuleId: null },
      { downloadRuleId: "stale" },
    ] as const)
      expect(check({ ...file, sessionFile: { ...liveFile(alex), ...patch } })).toBe(false);
    expect(check(file, undefined, { ...alex, deactivated: true })).toBe(false);
    expect(check(file, undefined, { ...alex, orgRole: null })).toBe(false);
    for (const permission of [G.VIEW, G.FILES_VIEW, G.FILES_DOWNLOAD, "work_session.*"]) {
      expect(check(file, [allow, view, deny(permission)])).toBe(false);
    }
  });

  for (const template of ["owner", "collaborator", "reviewer", "viewer"] as const) {
    for (const action of Object.keys(G) as (keyof typeof G)[]) {
      it(`${template} / ${action} with live facts and exact grants`, () => {
        const resource = withFile(owner, template);
        const rules = grants(owner);
        const allowed = new Set<string>(expected[template]).has(action);
        expect(decide(owner, resource, rules, G[action]).allowed).toBe(allowed);
        expect(decide(owner, resource, [...rules, deny(G[action])], G[action]).allowed).toBe(false);
      });
    }
  }
});

// Existing role rights are never a shortcut to a new action.
describe("session-specific grants and dependencies", () => {
  it("ignores broad allows, unrelated scope, a non-session target and mismatched tools", () => {
    const resource = { ...withFile(alex, "owner"), tool: "Edit" };
    const member = { ...alex, memberUnitPaths: [...alex.memberUnitPaths, ["other-dept"]] };
    const actions = Object.values(G).filter((p) => p !== G.VIEW && p !== G.PROMPT && p !== G.APPROVE);
    for (const action of actions) {
      const exact = grant(member, action);
      const parents = grants(member).filter((row) => row.permission !== action);
      expect(decide(member, resource, [...parents, { ...exact, tool: "Edit" }], action).allowed, action).toBe(
        true,
      );
      // Writing brings queue and steer whatever the rule says (ADR-0170); no broad rule adds anything else.
      for (const patch of [
        { permission: "work_session.*" },
        { subjectKind: "role", subjectId: "standard" },
        { subjectKind: "everyone", subjectId: null },
        { scopeUnitId: "other-dept" },
        { tool: "Bash" },
      ] as const)
        expect(decide(member, resource, [...parents, { ...exact, ...patch }], action).allowed, action).toBe(
          action === G.QUEUE || action === G.STEER,
        );
      expect(decide(member, orgResource(), [...parents, exact], action).allowed, action).toBe(false);
    }
    expect(() => session(alex, "invalid" as never)).toThrow();
  });

  it("a ceiling alone grants no new action beyond writing, nor a device bypass", () => {
    const resource = withFile(alex, "owner");
    const held = resolveEffectivePermissions(alex, resource, []).permissions;
    for (const action of Object.values(G)) {
      expect(held.has(action), action).toBe(
        action === G.VIEW || action === G.PROMPT || action === G.QUEUE || action === G.STEER,
      );
    }
    const rules = [grant(alex, G.FULL_CONTROL), rule("device.*", { subjectId: alex.id })];
    expect(decide(alex, resource, rules, G.FULL_CONTROL).allowed).toBe(true);
    for (const permission of [G.APPROVE, G.FILES_DOWNLOAD, G.CANCEL, "device.full_access"] as const)
      expect(decide(alex, resource, rules, permission).allowed, permission).toBe(false);
  });

  it("one's own queued message follows queue, someone else's only the rules that name the person", () => {
    const about = (template: WorkSessionTemplate | undefined, queuedPrompt: "own" | "other") =>
      session(alex, template, { queuedPrompt });
    const queue = [G.QUEUE, G.STEER, G.CANCEL, G.REORDER_QUEUE];
    for (const template of [undefined, "owner", "collaborator", "reviewer", "viewer"] as const) {
      const writes = template !== "reviewer" && template !== "viewer";
      for (const action of queue) {
        expect(decide(alex, about(template, "own"), [], action).allowed, `${template} ${action}`).toBe(
          writes,
        );
        expect(decide(alex, about(template, "other"), [], action).allowed, `${template} ${action}`).toBe(
          false,
        );
      }
    }
    // A named rule on someone else's message keeps its own ceiling and prerequisites.
    const named = [grant(alex, G.CANCEL), grant(alex, G.QUEUE)];
    expect(decide(alex, about("owner", "other"), named, G.CANCEL).allowed).toBe(true);
    expect(decide(alex, about("owner", "other"), named.slice(0, 1), G.CANCEL).allowed).toBe(false);
    expect(decide(alex, about("collaborator", "other"), named, G.CANCEL).allowed).toBe(false);
    // A deny still wins, and one on queue takes what follows from it.
    for (const action of queue)
      expect(
        decide(alex, about(undefined, "own"), [deny(action, { subjectId: alex.id })], action).allowed,
      ).toBe(false);
    const noQueue = [deny(G.QUEUE, { subjectId: alex.id })];
    expect(decide(alex, about(undefined, "own"), noQueue, G.CANCEL).denial?.reason).toBe("cannot_queue");
    expect(decide(alex, about(undefined, "own"), noQueue, G.STEER).allowed).toBe(true);
    // A reviewed launch keeps its frozen ceiling: without QUEUE in it, nothing of the queue.
    const launch = (rights: string[]) =>
      session(alex, "collaborator", { queuedPrompt: "own", access: ["viewer", "launch_bound", ...rights] });
    expect(decide(alex, launch([G.VIEW, G.PROMPT]), [], G.CANCEL).allowed).toBe(false);
    expect(decide(alex, launch([G.VIEW, G.PROMPT, G.QUEUE]), [], G.CANCEL).allowed).toBe(true);
    // An agent that may prompt gets none of it by itself.
    const bot: PrincipalFacts = { ...alex, kind: "agent", id: "bot", orgRole: null };
    const own = { ...about(undefined, "own"), relations: new Set(["viewer" as const]) };
    const mandate = [rule(G.PROMPT, { subjectKind: "agent", subjectId: "bot" })];
    for (const action of queue) expect(decide(bot, own, mandate, action).allowed, action).toBe(false);
  });

  it("closes read, prompt, queue and file prerequisites after denies, regardless of grant order", () => {
    const resource = withFile(owner, "owner");
    const rules = grants(owner);
    for (const [parent, children] of [
      [G.VIEW, [...Object.values(G).filter((action) => action !== G.VIEW), ...management]],
      [G.PROMPT, [G.STEER, G.QUEUE, G.REORDER_QUEUE, G.CANCEL]],
      [G.QUEUE, [G.REORDER_QUEUE, G.CANCEL]],
      [G.FILES_VIEW, [G.FILES_DOWNLOAD, G.FILES_SHARE, G.FILES_REQUEST]],
    ] as const) {
      const lower = deny(parent, { id: "later", scopeUnitId: "project" });
      const upper = deny(parent, { id: "first" });
      const control = resolveEffectivePermissions(owner, resource, rules);
      const decisions = [
        [...rules, lower, upper],
        [upper, lower, ...rules.toReversed()],
        [lower, ...rules.slice(8), upper, ...rules.slice(0, 8)],
      ].map((order) => resolveEffectivePermissions(owner, resource, order));
      for (const result of decisions) {
        expect(result.denied.get(parent)).toMatchObject({ layer: "org", ruleId: "first" });
        for (const child of children) {
          expect(control.permissions.has(child), child).toBe(true);
          expect(result.permissions.has(child), child).toBe(false);
          expect(result.denied.get(child)?.layer, child).toBe("resource");
          expect(result.denied.get(child), child).toEqual(decisions[0]?.denied.get(child));
        }
      }
    }
  });

  it("keeps queued cancellation distinct from a running interrupt and honors tool restrictions", () => {
    const resource = { ...withFile(owner, "owner"), tool: "Edit" };
    const rules = [...grants(owner), deny(G.QUEUE), deny(G.APPROVE, { id: "tool", tool: "Edit" })];
    expect(decide(owner, resource, rules, G.CANCEL).allowed).toBe(false);
    expect(decide(owner, resource, rules, "work_session.interrupt").allowed).toBe(true);
    expect(decide(owner, resource, rules, G.APPROVE).denial).toMatchObject({ layer: "tool", ruleId: "tool" });
    expect(decide(owner, { ...resource, tool: "Read" }, rules, G.APPROVE).allowed).toBe(true);
    expect(
      decide(owner, resource, [...grants(owner), deny("work_session.interrupt")], G.CANCEL).allowed,
    ).toBe(true);
  });

  it("preserves old unassigned decisions and refuses new actions on a revoked device or a hidden session", () => {
    const ordinary = session(owner);
    const rules = [deny(G.VIEW)];
    expect(decide(owner, ordinary, rules, G.PROMPT).allowed).toBe(true);
    expect(decide(owner, ordinary, rules, "work_session.visibility").allowed).toBe(false);
    for (const flag of ["device_revoked", "mcp_blocked"] as const) {
      const r = { ...withFile(owner, "owner"), state: new Set([flag]) };
      const result = resolveEffectivePermissions(owner, r, grants(owner));
      expect(result.permissions.has(G.VIEW)).toBe(flag === "device_revoked");
      for (const action of Object.values(G).filter((p) => p !== G.VIEW))
        expect(result.permissions.has(action), action).toBe(false);
    }
    const departed = session(alex, "owner", { createdBy: alex.id, access: ["creator_left"] });
    const history = resolveEffectivePermissions(alex, departed, grants(alex));
    expect(history.permissions.has(G.VIEW)).toBe(true);
    expect(history.permissions.has("work_session.archive")).toBe(true);
    expect(history.denied.get(G.FILES_VIEW)?.reason).toBe("left_project");
  });

  it("intersects the actual human with the agent and never lets an agent approve", () => {
    const bot = withFile(agent, "owner");
    const human = { principal: alex, resource: withFile(alex, "collaborator") };
    const rules = [...grants(agent), ...grants(alex)];
    const asBot = (rows: RuleFact[], reader = human, resource = bot) =>
      resolveEffectivePermissions(agent, resource, rows, reader);
    const allowed = asBot(rules);
    expect(allowed.permissions.has(G.QUEUE)).toBe(true);
    expect(allowed.permissions.has(G.FILES_DOWNLOAD)).toBe(true);
    expect(allowed.permissions.has(G.FULL_CONTROL)).toBe(false);
    expect(
      asBot(rules, { principal: owner, resource: withFile(owner, "owner") }).permissions.has(G.APPROVE),
    ).toBe(false);
    expect(decide(agent, bot, grants(agent), G.APPROVE).allowed).toBe(false);
    for (const p of [agent, alex]) {
      const noPrompt = deny(G.PROMPT, { subjectKind: p.kind === "user" ? "user" : "agent", subjectId: p.id });
      const refused = asBot([noPrompt, ...rules]);
      expect(refused.permissions.has(G.QUEUE)).toBe(false);
      expect(refused.permissions.has(G.STEER)).toBe(false);
      expect(refused.denied.get(G.PROMPT)?.layer).toBe(p.kind);
    }
    const asViewer = asBot(rules, { ...human, resource: withFile(alex, "viewer") });
    expect(asViewer.permissions.has(G.QUEUE)).toBe(false);
    expect(asViewer.permissions.has(G.FILES_DOWNLOAD)).toBe(false);
    const disabled = asBot(rules, { ...human, principal: { ...alex, deactivated: true } });
    expect(disabled.permissions.has(G.VIEW)).toBe(false);
  });

  it("requires separately resolved agent and human download facts for the same session and file", () => {
    const bot = withFile(agent, "owner");
    const person = withFile(alex, "collaborator");
    const rows = [...grants(agent), ...grants(alex)];
    const allows = (resource: ResourceFacts, human: ResourceFacts, rules = rows) =>
      decide(agent, resource, rules, G.FILES_DOWNLOAD, { principal: alex, resource: human }).allowed;
    expect(allows(bot, person)).toBe(true);
    expect(allows(person, person)).toBe(false);
    expect(allows(bot, bot)).toBe(false);
    expect(
      allows(
        bot,
        person,
        rows.filter((row) => row.id !== grant(agent, G.FILES_DOWNLOAD).id),
      ),
    ).toBe(false);
    expect(
      allows(
        bot,
        person,
        rows.filter((row) => row.id !== grant(alex, G.FILES_DOWNLOAD).id),
      ),
    ).toBe(false);
    expect(
      allows(bot, { ...person, fileId: otherId, sessionFile: { ...liveFile(alex), fileId: otherId } }),
    ).toBe(false);
    expect(
      allows(bot, { ...person, sessionId: otherId, sessionFile: { ...liveFile(alex), sessionId: otherId } }),
    ).toBe(false);
    // Evaluating both sets of facts must never add an action to either standalone set.
    const acting = resolveEffectivePermissions(agent, bot, rows, { principal: alex, resource: person });
    const agentOnly = resolveEffectivePermissions(agent, bot, rows);
    const humanOnly = resolveEffectivePermissions(alex, person, rows);
    for (const action of acting.permissions) {
      expect(agentOnly.permissions.has(action), action).toBe(true);
      expect(humanOnly.permissions.has(action), action).toBe(true);
    }
  });
});
