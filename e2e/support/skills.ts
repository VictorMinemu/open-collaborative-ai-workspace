import { createHash } from "node:crypto";
import { type APIRequestContext, type APIResponse, expect, type Page } from "@playwright/test";
import { BUILTIN_TOOLS } from "../../packages/contracts/src/bot-capabilities";
import {
  CreateSkillRequest,
  CreateSkillRuleRequest,
  PublishSkillRequest,
  PutWorkingFileRequest,
  ReviewDecisionRequest,
  SaveVersionRequest,
  type SkillPublishTarget,
  SkillReviewStarted,
  type SkillRuleTarget,
  SkillRuleView,
} from "../../packages/contracts/src/skill-store";
import { AgentChannelSkillDraft } from "../../packages/contracts/src/skills";
import type { FakeCellPlugin } from "./fake-cell-plugin";

/**
 * 07.27-20 (D-38, SKL-08): the skills helpers every W4 spec seeds with. Each one goes through the public `/api/v1`
 * routes as the person whose request context it is given (the API decides every step; no superuser, no database, no
 * test-only route), and every body is built by the contracts' schema before it is sent. The draft path also goes
 * through the fake cell's own Agent Channel call (`ocw_skill_draft`), exactly as the real plugin would.
 *
 * Frozen after 07.27 W2 (outline § 0): a W4 spec keeps any extra helper inside its own spec file. No import here reads
 * the environment file (this file never imports `../tests/env`).
 */

const BASE_URL = process.env.OCW_E2E_BASE_URL ?? "http://localhost:3000";

/** How long a helper waits for an asynchronous server step (the agent's draft card, a review). */
const POLL_MS = 20_000;

/** A failed route as an error naming what was asked, the status and the API's answer (never a silent pass). */
async function ensureOk(res: APIResponse, what: string): Promise<void> {
  if (res.ok()) return;
  throw new Error(`${what}: ${res.status()} ${await res.text()}`);
}

async function okJson<T>(res: APIResponse, what: string): Promise<T> {
  await ensureOk(res, what);
  return (await res.json()) as T;
}

/**
 * D-38: a new personal agent starts its onboarding interview by itself (07.26 D-01). A spec that is not about the
 * interview skips it right after creating the agent, as its owner: `POST /api/v1/agents/<id>/onboarding { action:
 * "skip" }`, which must answer `skipped`.
 */
export async function skipInterview(request: APIRequestContext, agentId: string): Promise<void> {
  const res = await request.post(`/api/v1/agents/${agentId}/onboarding`, { data: { action: "skip" } });
  const body = await okJson<{ status?: string | null }>(res, `skip the interview of ${agentId}`);
  if (body.status !== "skipped")
    throw new Error(`skip the interview of ${agentId}: status ${String(body.status)}`);
}

/** A personal skill to seed: the `CreateSkillRequest` fields plus extra text files (paths are `SkillPath`s). */
export interface SeedSkillInput {
  name: string;
  title: string;
  description: string;
  body: string;
  files?: ReadonlyArray<{ path: string; text: string }>;
}

/** The draft path's actors: the fake cell answering the agent, the person's chat with it and the agent. */
export interface SeedSkillViaDraft {
  draft: { plugin: FakeCellPlugin; chatId: string; agentId: string };
}

/**
 * A new personal skill of the person behind `api`, and the seq of its newest version.
 *
 * - Form path (default, R7, D-13): `POST /api/v1/skills` (`CreateSkillRequest`) answers v1 (seq 1). Extra `files` go
 *   through the person's working copy (`PUT /skills/<id>/working/files/<path>` with `baseSha: null` each, then one
 *   `POST /skills/<id>/working/save { bump: "minor" }`), which answers the new seq.
 * - Draft path (`via.draft`, D-11, D-12): the person writes "Make a skill from this." to the agent with the draft as an
 *   `ocw_skill_draft` directive (parsed by `AgentChannelSkillDraft` first), the fake cell posts it for the agent's turn
 *   on that very message (`plugin.skillDraftRequests`), the person reads the `skill_draft` card
 *   (`GET /api/v1/cards/<messageId>`) and saves it through the card decision route with the hash it was shown
 *   (`{ outcome: "approved", actionHash }`); the card then names the saved skill (v1, seq 1). A refused or blocked
 *   draft throws.
 */
export async function seedPersonalSkill(
  api: APIRequestContext,
  input: SeedSkillInput,
  via?: SeedSkillViaDraft,
): Promise<{ skillId: string; seq: number }> {
  return via ? seedThroughDraft(api, input, via.draft) : seedThroughForm(api, input);
}

async function seedThroughForm(
  api: APIRequestContext,
  input: SeedSkillInput,
): Promise<{ skillId: string; seq: number }> {
  const data = CreateSkillRequest.parse({
    title: input.title,
    name: input.name,
    description: input.description,
    body: input.body,
  });
  const created = await okJson<{ skillId: string; seq?: number }>(
    await api.post("/api/v1/skills", { data }),
    `create skill ${input.name}`,
  );
  const files = input.files ?? [];
  // D-04: a new skill's first version is seq 1.
  if (files.length === 0) return { skillId: created.skillId, seq: created.seq ?? 1 };
  for (const file of files) {
    const path = file.path.split("/").map(encodeURIComponent).join("/");
    await ensureOk(
      await api.put(`/api/v1/skills/${created.skillId}/working/files/${path}`, {
        data: PutWorkingFileRequest.parse({ text: file.text, baseSha: null }),
      }),
      `add ${file.path} to ${input.name}`,
    );
  }
  const saved = await okJson<{ seq: number }>(
    await api.post(`/api/v1/skills/${created.skillId}/working/save`, {
      data: SaveVersionRequest.parse({
        bump: "minor",
        changelog: `Added ${files.map((f) => f.path).join(", ")}`.slice(0, 200),
      }),
    }),
    `save ${input.name}`,
  );
  return { skillId: created.skillId, seq: saved.seq };
}

/** The draft's own keys as the model sends them (the cell adds the turn's `eventId`). */
const DraftArgs = AgentChannelSkillDraft.omit({ eventId: true });

async function seedThroughDraft(
  api: APIRequestContext,
  input: SeedSkillInput,
  via: SeedSkillViaDraft["draft"],
): Promise<{ skillId: string; seq: number }> {
  const args = DraftArgs.parse({
    name: input.name,
    title: input.title,
    description: input.description,
    body: input.body,
    ...(input.files && input.files.length > 0 ? { files: input.files } : {}),
  });
  const text = `Make a skill from this.\n[[call ${BUILTIN_TOOLS.skillDraft} ${JSON.stringify(args)}]]`;
  const posted = await okJson<{ id: string }>(
    await api.post(`/api/v1/conversations/${via.chatId}/messages`, { data: { body: text } }),
    `ask ${via.agentId} for ${input.name}`,
  );

  // The agent's turn for that message, then the draft its cell posted for that turn.
  const eventId = () =>
    via.plugin.events.find(
      (e) =>
        e.type === "agent.mention.v1" &&
        (e.data.message as { id?: string } | undefined)?.id === posted.id &&
        (e.data.agent as { id?: string } | undefined)?.id === via.agentId,
    )?.data.eventId;
  const request = () => {
    const id = eventId();
    return id === undefined ? undefined : via.plugin.skillDraftRequests.find((r) => r.eventId === id);
  };
  await expect
    .poll(() => request() !== undefined, { timeout: POLL_MS, message: `${input.name} drafted` })
    .toBe(true);
  const answer = request()?.body as {
    ok?: boolean;
    code?: string;
    messageId?: string;
    state?: string;
  } | null;
  if (answer?.ok !== true || typeof answer.messageId !== "string") {
    throw new Error(`draft ${input.name}: refused (${answer?.code ?? request()?.status})`);
  }
  if (answer.state !== "pending") throw new Error(`draft ${input.name}: ${String(answer.state)}`);
  const cardUrl = `/api/v1/cards/${answer.messageId}`;

  const card = await okJson<{ approval?: { actionHash?: string } | null }>(
    await api.get(cardUrl),
    `read the draft card of ${input.name}`,
  );
  const actionHash = card.approval?.actionHash;
  if (!actionHash) throw new Error(`draft card of ${input.name}: no approval to decide`);
  await ensureOk(
    await api.post(`${cardUrl}/decision`, { data: { outcome: "approved", actionHash } }),
    `save ${input.name}`,
  );

  const savedSkill = async () => {
    const res = await api.get(cardUrl);
    if (!res.ok()) return null;
    const view = (await res.json()) as { skillDraft?: { skillId?: string | null } | null };
    return view.skillDraft?.skillId ?? null;
  };
  await expect
    .poll(savedSkill, { timeout: POLL_MS, message: `${input.name} saved from its card` })
    .toEqual(expect.any(String));
  // D-04, D-12: the Save of a new skill's card writes its v1.
  return { skillId: (await savedSkill()) as string, seq: 1 };
}

/** Where a skill is published (D-26): a unit (team or department), the company, or a team project. */
export type PublishTarget =
  | { kind: "unit"; unitId: string }
  | { kind: "company" }
  | { kind: "project"; unitId: string };

const publishTargetOf = (t: PublishTarget): SkillPublishTarget =>
  t.kind === "company" ? { kind: "org" } : t.kind === "unit" ? t : { kind: "project", projectId: t.unitId };

/**
 * Publishes a personal skill through review (D-26, D-27): the author's `POST /api/v1/skills/<id>/publish`
 * (`PublishSkillRequest`, the version `seq`, by default the one the skill page shows: `GET /api/v1/skills/<id>`), then
 * the reviewer reads `GET /api/v1/skill-reviews/<reviewId>` (polled until it answers) and approves the manifest it was
 * shown: `POST /api/v1/skill-reviews/<reviewId>/decision { outcome: "approve", readScripts: true, manifestSha }`.
 */
export async function publishSkill(
  author: APIRequestContext,
  reviewer: APIRequestContext,
  skillId: string,
  target: PublishTarget,
  seq?: number,
): Promise<{ reviewId: string }> {
  let version = seq;
  if (version === undefined) {
    const detail = await okJson<{ stable?: { seq: number } | null; shown: { seq: number } }>(
      await author.get(`/api/v1/skills/${skillId}`),
      `read skill ${skillId}`,
    );
    version = detail.stable?.seq ?? detail.shown.seq;
  }
  const started = SkillReviewStarted.parse(
    await okJson(
      await author.post(`/api/v1/skills/${skillId}/publish`, {
        data: PublishSkillRequest.parse({ target: publishTargetOf(target), seq: version }),
      }),
      `publish skill ${skillId}`,
    ),
  );
  const reviewUrl = `/api/v1/skill-reviews/${started.reviewId}`;
  const manifest = async () => {
    const res = await reviewer.get(reviewUrl);
    return res.ok() ? (((await res.json()) as { manifestSha?: string }).manifestSha ?? null) : null;
  };
  let manifestSha: string | null = null;
  await expect
    .poll(
      async () => {
        manifestSha = await manifest();
        return manifestSha;
      },
      { timeout: POLL_MS, message: `review ${started.reviewId} readable by the reviewer` },
    )
    .toEqual(expect.any(String));
  await ensureOk(
    await reviewer.post(`${reviewUrl}/decision`, {
      data: ReviewDecisionRequest.parse({ outcome: "approve", readScripts: true, manifestSha }),
    }),
    `approve review ${started.reviewId}`,
  );
  return { reviewId: started.reviewId };
}

/** Who a rule requires a skill for (D-19): a unit, or the whole company. */
export type RequireTarget = { kind: "unit"; unitId: string } | { kind: "company" };

/**
 * Requires a skill (D-19): `POST /api/v1/skills/<id>/rules` (`CreateSkillRuleRequest`) as the person behind `api`,
 * following stable unless a version `seq` is named. Answers the rule's id (the `id` of the `SkillRuleView` it returns).
 */
export async function requireSkill(
  api: APIRequestContext,
  skillId: string,
  target: RequireTarget,
  version?: number | null,
): Promise<{ ruleId: string }> {
  const ruleTarget: SkillRuleTarget = target.kind === "company" ? { kind: "org" } : target;
  // The route answers the rule itself (`SkillRuleView`); its `id` is the rule's id.
  const rule = SkillRuleView.parse(
    await okJson(
      await api.post(`/api/v1/skills/${skillId}/rules`, {
        data: CreateSkillRuleRequest.parse({ target: ruleTarget, version: version ?? "stable" }),
      }),
      `require skill ${skillId}`,
    ),
  );
  return { ruleId: rule.id };
}

/** The Skills section's tabs (UI-SPEC R1, D-15). */
export type SkillsTab = "mine" | "shared" | "team" | "company" | "explore";

/** Opens the Skills section (`/skills`, on `tab` when given) and waits for its frame (`skills-page`). */
export async function openSkills(page: Page, tab?: SkillsTab): Promise<void> {
  await page.goto(`${BASE_URL}/skills${tab ? `?tab=${tab}` : ""}`);
  await page.getByTestId("skills-page").waitFor({ state: "visible", timeout: POLL_MS });
}

/**
 * The canary token of a skill (outline § 0 Personas): `ocw-canary-<name>-` and the first 12 hex characters of
 * sha256(`0727:<name>`). Deterministic, unique per name, no whitespace; the audience tests look for it in every turn.
 */
export function canaryToken(name: string): string {
  const digest = createHash("sha256").update(`0727:${name}`, "utf8").digest("hex").slice(0, 12);
  return `ocw-canary-${name}-${digest}`;
}

/**
 * Phase 07.45 (D-10, D-30): materializes the build's built-in catalog (skills and packs) into the caller's organization
 * now, through the test-only `POST /api/v1/test/skills/catalog-sync` (mounted only with `OCW_TEST_ROUTES=on`), so a spec
 * sees the catalog without waiting for the job. Answers whether anything changed; a repeated call changes nothing.
 */
export async function syncCatalog(api: APIRequestContext): Promise<{ changed: boolean }> {
  const res = await api.post("/api/v1/test/skills/catalog-sync", { data: {} });
  const body = await okJson<{ changed?: unknown }>(res, "sync the built-in catalog");
  expect(typeof body.changed, "catalog-sync answers { changed }").toBe("boolean");
  return { changed: body.changed === true };
}
