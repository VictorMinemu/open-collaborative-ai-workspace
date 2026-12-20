import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Jobs } from "./lib/jobs";
// Enter the module graph through the app after the hoisted mocks. Starting with
// a registrar can expose the original function to another registrar in the same cycle.
import "./app";
import * as conversationCompact from "./modules/agent-channel/compact";
import * as conversationSkills from "./modules/agent-channel/conversation-skills";
import * as skillDraft from "./modules/agent-channel/skill-draft";
import * as skillRead from "./modules/agent-channel/skills";
import * as approvalModule from "./modules/approval";
import * as skillsModule from "./modules/skills";
import * as botRoutes from "./modules/skills/bot-routes";
import * as cardView from "./modules/skills/card-view";
import * as draftRoutes from "./modules/skills/draft-routes";
import * as importRoutes from "./modules/skills/import/routes";
import * as skillJobs from "./modules/skills/jobs";
import * as kinds from "./modules/skills/kinds";
import * as reviewRoutes from "./modules/skills/review-routes";
import * as storeRoutes from "./modules/skills/routes";
import * as shareRoutes from "./modules/skills/share-routes";
import * as workingRoutes from "./modules/skills/working-routes";
import * as workSessionModule from "./modules/work-session";
import * as bundleRoutes from "./modules/work-session/skills-bundle-routes";
import * as sessionSkills from "./modules/work-session/skills-view";
import { type Json, ok, type SandboxStack, startSandboxStack } from "./testing-sandbox";

/**
 * Phase 07.27-06 (D-21, D-22, D-36; outline § 3.7): every API seam the later plans of the phase fill exists in its final
 * file with its final signature, is called exactly once at boot in its scope, and the skills module is built after the
 * approval module and before the work-session module. The 07.26 system skills answer exactly as before, the five skill
 * queues have a handler each (stubs that throw, so pg-boss keeps a job failed and retryable until its plan lands), and
 * neither skill approval kind can approve anything yet.
 *
 * This file asserts calls and wiring only, never a route's status: wave 2 and 3 fill the bodies and this file stays green.
 * `vi.mock` only spies: every wrapped function keeps its real implementation.
 */

const { spyOn } = vi.hoisted(() => ({
  /** The module with every exported function whose name starts with one of `prefixes` wrapped in a spy. */
  spyOn:
    (...prefixes: string[]) =>
    (mod: Record<string, unknown>): Record<string, unknown> =>
      Object.fromEntries(
        Object.entries(mod).map(([name, value]) => [
          name,
          prefixes.some((p) => name.startsWith(p)) && typeof value === "function"
            ? vi.fn(value as (...args: unknown[]) => unknown).mockName(name)
            : value,
        ]),
      ),
}));

vi.mock("./modules/skills/routes", async (orig) => spyOn("register")(await orig()));
vi.mock("./modules/skills/working-routes", async (orig) => spyOn("register")(await orig()));
vi.mock("./modules/skills/share-routes", async (orig) => spyOn("register")(await orig()));
vi.mock("./modules/skills/review-routes", async (orig) => spyOn("register")(await orig()));
vi.mock("./modules/skills/draft-routes", async (orig) => spyOn("register")(await orig()));
vi.mock("./modules/skills/bot-routes", async (orig) => spyOn("register")(await orig()));
vi.mock("./modules/skills/import/routes", async (orig) => spyOn("register")(await orig()));
vi.mock("./modules/skills/jobs", async (orig) => spyOn("register")(await orig()));
vi.mock("./modules/skills/kinds", async (orig) => spyOn("register")(await orig()));
vi.mock("./modules/skills/card-view", async (orig) => spyOn("register")(await orig()));
vi.mock("./modules/agent-channel/skills", async (orig) => spyOn("register")(await orig()));
vi.mock("./modules/agent-channel/skill-draft", async (orig) => spyOn("register")(await orig()));
vi.mock("./modules/agent-channel/compact", async (orig) => spyOn("register")(await orig()));
vi.mock("./modules/agent-channel/conversation-skills", async (orig) => spyOn("register")(await orig()));
vi.mock("./modules/work-session/skills-bundle-routes", async (orig) => spyOn("register")(await orig()));
vi.mock("./modules/work-session/skills-view", async (orig) => spyOn("register")(await orig()));
vi.mock("./modules/skills", async (orig) => spyOn("createSkillsModule")(await orig()));
vi.mock("./modules/approval", async (orig) => spyOn("createApprovalModule")(await orig()));
vi.mock("./modules/work-session", async (orig) => spyOn("createWorkSessionModule")(await orig()));

const spied = (fn: unknown) => vi.mocked(fn as (...args: unknown[]) => unknown);

/** The five queues of the phase (outline § 3.1), in the order 07.27-04 adds them to the catalog. */
const SKILL_QUEUES = [
  "skill_import.parse",
  "skill_offer.fanout",
  "skill_required.fanout",
  "skill_object.sweep",
  "skill_review.expire",
];

let s: SandboxStack;

beforeAll(async () => {
  // The registrars run once, at boot (here); Vitest clears every mock's calls before each test by default, which would
  // erase exactly what this file proves. Restored in afterAll.
  vi.setConfig({ clearMocks: false });
  s = await startSandboxStack();
}, 240_000);

afterAll(async () => {
  vi.resetConfig();
  await s?.stop();
});

/** The skills module the app built (the one value `createSkillsModule` returned). */
function builtSkills(): skillsModule.SkillsModule {
  const made = spied(skillsModule.createSkillsModule).mock.results[0];
  expect(made?.type).toBe("return");
  return made?.value as skillsModule.SkillsModule;
}

describe("07.27 skills seams (07.27-06)", () => {
  it("every § 3.7 registrar is invoked once in its scope", () => {
    const spies = [
      // the skills module: seven person-route registrars, the jobs, the approval kinds and the card view
      storeRoutes.registerSkillStoreRoutes,
      workingRoutes.registerSkillWorkingRoutes,
      shareRoutes.registerSkillShareRoutes,
      reviewRoutes.registerSkillReviewRoutes,
      draftRoutes.registerSkillDraftUserRoutes,
      botRoutes.registerBotSkillRoutes,
      importRoutes.registerSkillImportRoutes,
      skillJobs.registerSkillJobs,
      kinds.registerSkillApprovalKinds,
      cardView.registerSkillDraftCardView,
      // the agent channel: the 07.26 read route, two cell routes and two person routes
      skillRead.registerSkillRoutes,
      skillDraft.registerSkillDraftRoutes,
      conversationCompact.registerCompactRoutes,
      conversationCompact.registerConversationCompactRoutes,
      conversationSkills.registerConversationSkillRoutes,
      // the work session: the device bundle route and the per-viewer session view
      bundleRoutes.registerSkillBundleRoutes,
      sessionSkills.registerSessionSkillRoutes,
    ].map(spied);
    expect(spies).toHaveLength(17);
    for (const spy of spies) {
      expect(vi.isMockFunction(spy), spy.getMockName()).toBe(true);
      expect(spy, spy.getMockName()).toHaveBeenCalledTimes(1);
    }

    // The cell routes register inside the cell scope (under /agent-channel/v1), the person routes on the module's app.
    const cellScope = spied(skillRead.registerSkillRoutes).mock.calls[0]?.[0];
    const userApp = spied(conversationSkills.registerConversationSkillRoutes).mock.calls[0]?.[0];
    expect(cellScope).toBeDefined();
    expect(userApp).toBeDefined();
    expect(userApp).not.toBe(cellScope);
    expect(spied(skillDraft.registerSkillDraftRoutes).mock.calls[0]?.[0]).toBe(cellScope);
    expect(spied(conversationCompact.registerCompactRoutes).mock.calls[0]?.[0]).toBe(cellScope);
    expect(spied(conversationCompact.registerConversationCompactRoutes).mock.calls[0]?.[0]).toBe(userApp);

    // One skills module reaches every consumer: the agent channel's and the work session's registrars get the same one.
    const skills = builtSkills();
    const depsOf = (fn: unknown, at: number) =>
      spied(fn).mock.calls[0]?.[at] as { skills?: unknown } | undefined;
    expect(depsOf(skillRead.registerSkillRoutes, 2)?.skills).toBe(skills);
    expect(depsOf(skillDraft.registerSkillDraftRoutes, 2)?.skills).toBe(skills);
    expect(depsOf(conversationSkills.registerConversationSkillRoutes, 2)?.skills).toBe(skills);
    expect(depsOf(bundleRoutes.registerSkillBundleRoutes, 2)?.skills).toBe(skills);
    expect(depsOf(sessionSkills.registerSessionSkillRoutes, 2)?.skills).toBe(skills);
    // The skills module's own registrars all get its one context, and the jobs register on the app's job runtime.
    for (const fn of [
      storeRoutes.registerSkillStoreRoutes,
      importRoutes.registerSkillImportRoutes,
      kinds.registerSkillApprovalKinds,
      cardView.registerSkillDraftCardView,
    ]) {
      const call = spied(fn).mock.calls[0];
      expect(call?.[call.length - 1], spied(fn).getMockName()).toBe(skills.ctx);
    }
    expect(spied(skillJobs.registerSkillJobs).mock.calls[0]).toEqual([s.stack.built.core.jobs, skills.ctx]);
  });

  it("the app builds with createSkillsModule between approvals and workSession", async () => {
    const create = spied(skillsModule.createSkillsModule);
    expect(create).toHaveBeenCalledTimes(1);
    const [approvalOrder] = spied(approvalModule.createApprovalModule).mock.invocationCallOrder;
    const [skillsOrder] = create.mock.invocationCallOrder;
    const [workSessionOrder] = spied(workSessionModule.createWorkSessionModule).mock.invocationCallOrder;
    expect(approvalOrder).toBeLessThan(skillsOrder as number);
    expect(skillsOrder).toBeLessThan(workSessionOrder as number);

    // It is built on the app's one approval service and one object storage, and mounted as a module.
    const deps = create.mock.calls[0]?.[1] as { approvals: unknown; storage: unknown };
    expect(deps.approvals).toBe(s.stack.built.approvals);
    expect(deps.storage).toBe(s.stack.built.storage);
    expect(builtSkills().ctx.approvals).toBe(s.stack.built.approvals);
    expect(s.stack.built.moduleNames).toContain("skills");
    expect((await s.victor.request("GET", "/health")).status).toBe(200);
  });

  it("registerSkillJobs registers handlers for exactly the five skill queues", async () => {
    const work = vi.fn();
    const schedule = vi.fn();
    const jobs = { work, schedule } as unknown as Jobs;
    // The original registrar (the spy's implementation), so the boot-time count above stays one.
    const register = spied(skillJobs.registerSkillJobs).getMockImplementation();
    expect(register).toBeDefined();
    register?.(jobs, builtSkills().ctx);

    expect(work.mock.calls.map((c) => c[0]).sort()).toEqual([...SKILL_QUEUES].sort());
    expect(schedule).not.toHaveBeenCalled();
    // Until its plan fills it, every handler throws: pg-boss keeps the job failed and retryable (a `skill_object.sweep`
    // queued before 07.27-27 lands is retried later instead of being consumed without deleting anything). A filled
    // handler (07.27-12: the two fan-outs; 07.27-16: the import parse; 07.27-27: the object sweep; 07.27-32: the review
    // expiry) does nothing for ids that name no row.
    const filled: Record<string, Record<string, string>> = {
      "skill_import.parse": { importId: randomUUID(), ownerUserId: randomUUID() },
      "skill_object.sweep": {},
      "skill_offer.fanout": { shareId: randomUUID() },
      "skill_required.fanout": { installId: randomUUID() },
      "skill_review.expire": {},
    };
    for (const [queue, handler] of work.mock.calls as [string, (data: unknown) => Promise<void>][]) {
      const ids = filled[queue];
      if (ids) {
        await expect(handler({ organizationId: randomUUID(), ...ids }), queue).resolves.toBeUndefined();
        continue;
      }
      await expect(handler({ organizationId: randomUUID() }), queue).rejects.toBeInstanceOf(
        skillJobs.SkillJobNotImplementedError,
      );
    }
  });

  it("the 07.26 system skills answer exactly as before through the module", async () => {
    const skills = await skillsModule.systemSkills();
    const listed = skills.listed().find((x) => x.name === "about-ocw");
    expect(listed).toBeDefined();
    expect(listed?.version).toMatch(/^[0-9a-f]{64}$/);

    // A team bot's live turn reads it through the cell route: the shipped text, its version and files.
    const ev = await s.turnOf(s.sam, s.samDm, s.scoutId, { body: "how does OCW work?" });
    const res = await ok(s.cell("/skills/read", { eventId: ev.eventId, name: "about-ocw" }));
    expect(res).toEqual({
      ok: true,
      name: "about-ocw",
      file: "SKILL.md",
      version: listed?.version,
      text: await readFile(new URL("./modules/skills/system/about-ocw/SKILL.md", import.meta.url), "utf8"),
      files: ["SKILL.md", "where-to-find.md"],
    });
  });

  it("a skill.save request can never be approved yet (and neither can skill.publish)", async () => {
    const { core, approvals } = s.stack.built;
    for (const [kind, resourceType] of [
      ["skill.save", "skill_draft"],
      ["skill.publish", "skill_review"],
    ] as const) {
      // No request of either kind can be created while its hooks are stubs (the hash input refuses).
      await expect(
        core.db.withTenant({ organizationId: s.orgA, userId: s.samId }, (tx) =>
          approvals.request(tx, {
            kind,
            resourceId: randomUUID(),
            requestedByAgentId: null,
            requestedForUserId: s.samId,
            eventId: null,
          }),
        ),
      ).rejects.toThrow();
      expect(
        (await s.su.query("select count(*)::int as n from app.approval_requests where kind = $1", [kind]))
          .rows[0],
      ).toEqual({ n: 0 });

      // A pending row of the kind seeded underneath: the kind is known (its requester sees it), nobody may decide it.
      const actionHash = "a".repeat(64);
      const id = (
        (
          await s.su.query(
            `insert into app.approval_requests
               (organization_id, kind, mode, resource_type, resource_id, action_hash, requested_for_user_id, expires_at)
             values ($1, $2, 'server_apply', $3, $4, $5, $6, now() + interval '1 hour') returning id`,
            [s.orgA, kind, resourceType, randomUUID(), actionHash, s.samId],
          )
        ).rows[0] as Json
      ).id as string;
      for (const decider of [s.samId, s.victorId]) {
        const err = await core.db
          .withTenant({ organizationId: s.orgA, userId: decider }, (tx) =>
            approvals.decide(tx, { id, deciderUserId: decider, outcome: "approved", actionHash }),
          )
          .then(
            () => null,
            (e: unknown) => e as { statusCode?: number; code?: string },
          );
        expect(
          err,
          `${kind} decided by ${decider === s.samId ? "its requester" : "an admin"}`,
        ).not.toBeNull();
        // The requester sees the request (403 not_approver); anyone else is told it does not exist (404).
        expect(err?.statusCode).toBe(decider === s.samId ? 403 : 404);
      }
      const row = (
        await s.su.query("select status, decided_by from app.approval_requests where id = $1", [id])
      ).rows[0] as Json;
      expect(row).toEqual({ status: "pending", decided_by: null });
      const decided = await s.su.query(
        "select action from app.audit_events where resource_id = $1 and action like 'approval.%'",
        [id],
      );
      expect(decided.rows).toEqual([]);
    }
  });
});
