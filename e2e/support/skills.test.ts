import type { APIRequestContext, Page } from "@playwright/test";
import { describe, expect, it } from "vitest";
import {
  CreateSkillRequest,
  CreateSkillRuleRequest,
  PublishSkillRequest,
  SkillRuleView,
} from "../../packages/contracts/src/skill-store";
import type { FakeCellEvent, FakeCellPlugin, TurnToolRequest } from "./fake-cell-plugin";
import {
  canaryToken,
  openSkills,
  publishSkill,
  requireSkill,
  seedPersonalSkill,
  skipInterview,
} from "./skills";

/**
 * 07.27-20 (D-38): the skills helpers seed only through public routes. A recording stub request context answers from a
 * per-route table (no network, no stack), so the order, the bodies and the error handling are checked here; the W4
 * specs run them against the real API.
 */

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const AGENT = ID(1);
const CHAT = ID(2);
const MESSAGE = ID(3);
const EVENT = ID(4);
const CARD = ID(5);
const SKILL = ID(6);
const REVIEW = ID(7);
const UNIT = ID(8);
const RULE = ID(9);
const DRAFT = ID(10);
const HASH = "a".repeat(64);
const MANIFEST = "b".repeat(64);

type Call = { method: "GET" | "POST" | "PUT"; url: string; data?: unknown };
type Reply = { status: number; body: unknown };

function stub(route: (call: Call) => Reply | undefined): { api: APIRequestContext; calls: Call[] } {
  const calls: Call[] = [];
  const respond = (call: Call) => {
    calls.push(call);
    const reply = route(call) ?? { status: 404, body: { code: "not_found" } };
    return Promise.resolve({
      ok: () => reply.status >= 200 && reply.status < 300,
      status: () => reply.status,
      json: () => Promise.resolve(reply.body),
      text: () => Promise.resolve(JSON.stringify(reply.body)),
    });
  };
  const api = {
    get: (url: string) => respond({ method: "GET", url }),
    post: (url: string, opts?: { data?: unknown }) => respond({ method: "POST", url, data: opts?.data }),
    put: (url: string, opts?: { data?: unknown }) => respond({ method: "PUT", url, data: opts?.data }),
  };
  return { api: api as unknown as APIRequestContext, calls };
}

const INPUT = {
  name: "supplier-emails",
  title: "Supplier emails",
  description: "How we write to suppliers.",
  body: "# Supplier emails\n\nShort and friendly.\n",
};

describe("skills helpers (07.27-20, D-38)", () => {
  it("skipInterview calls POST /agents/:id/onboarding {action:'skip'} (D-38)", async () => {
    const ok = stub((c) =>
      c.method === "POST" && c.url === `/api/v1/agents/${AGENT}/onboarding`
        ? { status: 200, body: { status: "skipped" } }
        : undefined,
    );
    await skipInterview(ok.api, AGENT);
    expect(ok.calls).toEqual([
      { method: "POST", url: `/api/v1/agents/${AGENT}/onboarding`, data: { action: "skip" } },
    ]);

    const refused = stub(() => ({ status: 403, body: { code: "forbidden" } }));
    await expect(skipInterview(refused.api, AGENT)).rejects.toThrow(/403/u);
    expect(refused.calls).toHaveLength(1);
  });

  it("seedSkill creates a personal skill through the draft path and publishSkill through review", async () => {
    // Form path, no extra files: exactly one POST /skills, its body the contracts' CreateSkillRequest.
    const form = stub((c) =>
      c.method === "POST" && c.url === "/api/v1/skills"
        ? { status: 201, body: { skillId: SKILL } }
        : undefined,
    );
    expect(await seedPersonalSkill(form.api, INPUT)).toEqual({ skillId: SKILL, seq: 1 });
    expect(form.calls).toEqual([{ method: "POST", url: "/api/v1/skills", data: INPUT }]);
    expect(CreateSkillRequest.safeParse(form.calls[0]?.data).success).toBe(true);
    await expect(seedPersonalSkill(form.api, { ...INPUT, name: "Supplier Emails" })).rejects.toThrow();
    expect(form.calls).toHaveLength(1);

    // Form path with files: each file through the working copy, then one saved version.
    const withFiles = stub((c) => {
      if (c.method === "POST" && c.url === "/api/v1/skills") return { status: 201, body: { skillId: SKILL } };
      if (c.method === "PUT") return { status: 200, body: {} };
      if (c.method === "POST" && c.url === `/api/v1/skills/${SKILL}/working/save`) {
        return { status: 201, body: { seq: 2, version: "1.1.0" } };
      }
      return undefined;
    });
    const files = [{ path: "references/tone.md", text: "Plain words.\n" }];
    expect(await seedPersonalSkill(withFiles.api, { ...INPUT, files })).toEqual({ skillId: SKILL, seq: 2 });
    expect(withFiles.calls).toEqual([
      { method: "POST", url: "/api/v1/skills", data: INPUT },
      {
        method: "PUT",
        url: `/api/v1/skills/${SKILL}/working/files/references/tone.md`,
        data: { text: "Plain words.\n", baseSha: null },
      },
      {
        method: "POST",
        url: `/api/v1/skills/${SKILL}/working/save`,
        data: { bump: "minor", changelog: "Added references/tone.md" },
      },
    ]);

    // Draft path: the person asks the agent, the fake cell drafts, the person saves the card.
    const events: FakeCellEvent[] = [];
    const skillDraftRequests: TurnToolRequest[] = [];
    const plugin = { events, skillDraftRequests } as unknown as FakeCellPlugin;
    let decided = false;
    const draft = stub((c) => {
      if (c.method === "POST" && c.url === `/api/v1/conversations/${CHAT}/messages`) {
        // The agent's turn for this very message, and the draft its cell posted for it.
        events.push({
          seq: 1,
          type: "agent.mention.v1",
          data: { seq: 1, eventId: EVENT, agent: { id: AGENT }, message: { id: MESSAGE } },
        });
        skillDraftRequests.push({
          eventId: EVENT,
          path: "/skills/draft",
          sent: { eventId: EVENT, ...INPUT },
          status: 200,
          body: { ok: true, draftId: DRAFT, messageId: CARD, state: "pending" },
        });
        return { status: 200, body: { id: MESSAGE, seq: 1, body: "", threadId: null } };
      }
      if (c.method === "GET" && c.url === `/api/v1/cards/${CARD}`) {
        return {
          status: 200,
          body: {
            kind: "skill_draft",
            approval: { id: ID(11), actionHash: HASH, status: decided ? "applied" : "pending" },
            skillDraft: { draftId: DRAFT, skillId: decided ? SKILL : null },
          },
        };
      }
      if (c.method === "POST" && c.url === `/api/v1/cards/${CARD}/decision`) {
        decided = true;
        return { status: 200, body: {} };
      }
      return undefined;
    });
    expect(
      await seedPersonalSkill(draft.api, INPUT, { draft: { plugin, chatId: CHAT, agentId: AGENT } }),
    ).toEqual({ skillId: SKILL, seq: 1 });
    const [ask, ...rest] = draft.calls;
    expect(ask).toMatchObject({ method: "POST", url: `/api/v1/conversations/${CHAT}/messages` });
    const asked = String((ask?.data as { body?: string } | undefined)?.body);
    expect(asked).toMatch(/^Make a skill from this\./u);
    expect(asked).toContain(`[[call ocw_skill_draft ${JSON.stringify(INPUT)}]]`);
    expect(rest.slice(0, 2)).toEqual([
      { method: "GET", url: `/api/v1/cards/${CARD}` },
      {
        method: "POST",
        url: `/api/v1/cards/${CARD}/decision`,
        data: { outcome: "approved", actionHash: HASH },
      },
    ]);
    expect(rest.slice(2).every((c) => c.method === "GET" && c.url === `/api/v1/cards/${CARD}`)).toBe(true);

    // publishSkill: the author asks, the reviewer reads the review and approves the manifest it was shown.
    const author = stub((c) => {
      if (c.method === "GET" && c.url === `/api/v1/skills/${SKILL}`) {
        return { status: 200, body: { id: SKILL, stable: { seq: 3, version: "1.2.0" }, shown: { seq: 3 } } };
      }
      if (c.method === "POST" && c.url === `/api/v1/skills/${SKILL}/publish`) {
        return { status: 200, body: { reviewId: REVIEW, selfReview: false } };
      }
      return undefined;
    });
    const reviewer = stub((c) => {
      if (c.method === "GET" && c.url === `/api/v1/skill-reviews/${REVIEW}`) {
        return { status: 200, body: { id: REVIEW, status: "pending", manifestSha: MANIFEST } };
      }
      if (c.method === "POST" && c.url === `/api/v1/skill-reviews/${REVIEW}/decision`) {
        return { status: 200, body: {} };
      }
      return undefined;
    });
    expect(await publishSkill(author.api, reviewer.api, SKILL, { kind: "unit", unitId: UNIT })).toEqual({
      reviewId: REVIEW,
    });
    expect(author.calls).toEqual([
      { method: "GET", url: `/api/v1/skills/${SKILL}` },
      {
        method: "POST",
        url: `/api/v1/skills/${SKILL}/publish`,
        data: { target: { kind: "unit", unitId: UNIT }, seq: 3 },
      },
    ]);
    expect(PublishSkillRequest.safeParse(author.calls[1]?.data).success).toBe(true);
    expect(reviewer.calls).toEqual([
      { method: "GET", url: `/api/v1/skill-reviews/${REVIEW}` },
      {
        method: "POST",
        url: `/api/v1/skill-reviews/${REVIEW}/decision`,
        data: { outcome: "approve", readScripts: true, manifestSha: MANIFEST },
      },
    ]);
    // The company and a project map to the contracts' targets; a given seq skips the read.
    author.calls.length = 0;
    await publishSkill(author.api, reviewer.api, SKILL, { kind: "company" }, 1);
    await publishSkill(author.api, reviewer.api, SKILL, { kind: "project", unitId: UNIT }, 1);
    expect(author.calls.map((c) => c.data)).toEqual([
      { target: { kind: "org" }, seq: 1 },
      { target: { kind: "project", projectId: UNIT }, seq: 1 },
    ]);

    // requireSkill: one POST /skills/:id/rules, stable unless a version is named; the route answers the rule
    // (`SkillRuleView`), whose `id` the helper returns as `ruleId`.
    const ruleView = {
      id: RULE,
      target: { kind: "unit", unitId: UNIT, unitName: "Sales", unitKind: "department" },
      pinned: null,
      createdAt: "2026-12-12T10:00:00.000Z",
      createdBy: { id: AGENT, name: "Lia Park" },
      canChange: true,
    };
    expect(SkillRuleView.safeParse(ruleView).success, "the stub answers a real SkillRuleView").toBe(true);
    const rules = stub((c) =>
      c.method === "POST" && c.url === `/api/v1/skills/${SKILL}/rules`
        ? { status: 200, body: ruleView }
        : undefined,
    );
    expect(await requireSkill(rules.api, SKILL, { kind: "unit", unitId: UNIT })).toEqual({ ruleId: RULE });
    await requireSkill(rules.api, SKILL, { kind: "company" }, 2);
    await requireSkill(rules.api, SKILL, { kind: "company" }, null);
    expect(rules.calls.map((c) => c.data)).toEqual([
      { target: { kind: "unit", unitId: UNIT }, version: "stable" },
      { target: { kind: "org" }, version: 2 },
      { target: { kind: "org" }, version: "stable" },
    ]);
    for (const c of rules.calls) expect(CreateSkillRuleRequest.safeParse(c.data).success).toBe(true);
  });

  it("a refused draft or a refused route throws with its code or status", async () => {
    const events: FakeCellEvent[] = [];
    const skillDraftRequests: TurnToolRequest[] = [];
    const plugin = { events, skillDraftRequests } as unknown as FakeCellPlugin;
    const blocked = stub((c) => {
      if (c.method !== "POST") return undefined;
      events.push({
        seq: 1,
        type: "agent.mention.v1",
        data: { seq: 1, eventId: EVENT, agent: { id: AGENT }, message: { id: MESSAGE } },
      });
      skillDraftRequests.push({
        eventId: EVENT,
        path: "/skills/draft",
        sent: { eventId: EVENT, ...INPUT },
        status: 200,
        body: { ok: true, draftId: DRAFT, messageId: CARD, state: "blocked" },
      });
      return { status: 200, body: { id: MESSAGE } };
    });
    await expect(
      seedPersonalSkill(blocked.api, INPUT, { draft: { plugin, chatId: CHAT, agentId: AGENT } }),
    ).rejects.toThrow(/blocked/u);

    const taken = stub(() => ({ status: 409, body: { code: "skill_name_taken" } }));
    await expect(seedPersonalSkill(taken.api, INPUT)).rejects.toThrow(/409.*skill_name_taken/u);
    await expect(requireSkill(taken.api, SKILL, { kind: "company" })).rejects.toThrow(/409/u);
  });

  it("canary archives carry a unique token per skill", () => {
    const names = ["canary-personal", "canary-team", "canary-company"];
    const tokens = names.map(canaryToken);
    expect(names.map(canaryToken)).toEqual(tokens);
    expect(new Set(tokens).size).toBe(3);
    for (const [i, token] of tokens.entries()) {
      expect(token).toMatch(new RegExp(`^ocw-canary-${names[i]}-[0-9a-f]{12}$`, "u"));
      expect(token).not.toMatch(/\s/u);
    }
  });

  it("openSkills opens /skills (with ?tab=) and waits for the page frame", async () => {
    const visited: string[] = [];
    const waited: string[] = [];
    const page = {
      goto: (url: string) => {
        visited.push(url);
        return Promise.resolve(null);
      },
      getByTestId: (id: string) => ({
        waitFor: () => {
          waited.push(id);
          return Promise.resolve();
        },
      }),
    } as unknown as Page;
    await openSkills(page);
    await openSkills(page, "company");
    expect(visited.map((u) => new URL(u).pathname + new URL(u).search)).toEqual([
      "/skills",
      "/skills?tab=company",
    ]);
    expect(waited).toEqual(["skills-page", "skills-page"]);
  });
});
