import { CreateSkillRequest, CreateSkillResponse } from "@ocw/contracts";
import type { FastifyRequest } from "fastify";
import type { z } from "zod";
import { markDecided } from "../../authz";
import { type App, authOf, tenant } from "../../core";
import { createSkillFromForm, skillInvalid } from "./create";
import type { SkillsCtx } from "./index";

/**
 * A request body parsed against its contract, as the skills routes refuse it: any failure is the one 400
 * `skill_invalid` (never Fastify's validation dump, which would echo the request's shape). The route keeps the schema
 * for the API docs and attaches the validation result instead of throwing it (`attachValidation`).
 */
function bodyOf<T extends z.ZodType>(req: FastifyRequest, schema: T): z.infer<T> {
  if (req.validationError) throw skillInvalid("This request is not valid");
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) throw skillInvalid("This request is not valid");
  return parsed.data;
}

/**
 * A person's skill authoring routes [07.27-26] (D-12, D-13, D-59; UI-SPEC R5, R7): `POST /skills` creates a personal
 * skill from the form (grain `skill.create`); the working-copy routes below edit, upload, rename, delete, load a draft,
 * Save version and Discard (grain `skill.use`; maintainers only, decided in `working.ts`).
 *
 * Every route is a signed-in member's (`authz: "user"`), answers `no-store`, and runs in one tenant transaction as the
 * person. Skill text is data in the request and the answer only: never a log line or an audit row.
 */
export function registerSkillWorkingRoutes(app: App, ctx: SkillsCtx): void {
  const { core, perms } = ctx;
  const tags = ["skills"];
  const creator = {
    config: { authz: "user" as const },
    attachValidation: true,
    preHandler: [core.identity.requireUser, perms.requirePermission("skill.create")],
  };
  const actorOf = (req: FastifyRequest) => {
    markDecided(req);
    return { ...tenant(req), userId: authOf(req).userId };
  };

  // POST /api/v1/skills (R7, D-13): a new personal skill from the form, optionally closing an agent's draft card.
  app.post(
    "/skills",
    { ...creator, schema: { tags, body: CreateSkillRequest, response: { 201: CreateSkillResponse } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const request = bodyOf(req, CreateSkillRequest);
      const actor = actorOf(req);
      const { skillId } = await core.db.withTenant(actor, (tx) =>
        createSkillFromForm(tx, ctx, { userId: actor.userId, request }),
      );
      return reply.status(201).send({ skillId });
    },
  );
}
