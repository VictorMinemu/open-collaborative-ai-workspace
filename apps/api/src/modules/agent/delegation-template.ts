import {
  AgentUsername,
  type BotCapabilities,
  canonicalJson,
  DELEGATION_INSTRUCTIONS,
  DelegationProposal,
  DelegationReview,
  isSubscriptionProvider,
  type ReviewIdentity,
} from "@ocw/contracts";
import { modelProviders, type Tx } from "@ocw/db";
import { asc } from "drizzle-orm";
import type { Core } from "../../core";
import { conflict } from "../../lib/errors";
import { availableTeamUsername, type TeamAgentInput } from "./create";
import { slugifyUsername } from "./providers";
import { allowedModels, loadAgentUnit } from "./service";

type CreateChange = Extract<DelegationReview["change"], { operation: "create" }>;
// This is the entire template, including fields normally enabled by team defaults.
// A change requires a new version and a new review. No tool or account is installed.
const capabilities = {
  internet: false,
  memory: false,
  dateTime: false,
  browser: false,
  sandbox: false,
  longTasks: false,
  replyMode: "mentions",
  dailyLimit: 100,
} as const satisfies BotCapabilities;
const changed = () => conflict("Review the team's current settings and try again.", "delegation_changed");

async function creationUnit(tx: Tx, unitId: string | null) {
  const unit = await loadAgentUnit(tx, unitId);
  if (unitId && !unit) throw changed();
  return unit;
}

/** Select an allowed organization model without falling back to a subscription pool. */
export async function delegatedCreation(
  core: Core,
  tx: Tx,
  requester: ReviewIdentity,
  input: unknown,
): Promise<CreateChange> {
  const proposal = DelegationProposal.safeParse(input);
  if (!proposal.success || proposal.data.operation !== "create") throw changed();
  const { name, description, unitId } = proposal.data;
  const unit = await creationUnit(tx, unitId);
  const username = AgentUsername.safeParse(slugifyUsername(name));
  if (!username.success) throw changed();
  await availableTeamUsername(tx, name, username.data);
  await tx
    .select({ id: modelProviders.id })
    .from(modelProviders)
    .orderBy(asc(modelProviders.id))
    .for("share");
  const models = (await allowedModels(core, tx)).filter((m) => !isSubscriptionProvider(m.provider));
  const model = models.find((m) => m.isDefault) ?? models[0];
  if (!model || isSubscriptionProvider(model.provider)) throw changed();
  return {
    operation: "create",
    after: { name, description: description ?? null },
    username: username.data,
    owner: unit ? requester : null,
    modelProvider: model.provider,
    modelId: model.modelId,
    instructions: DELEGATION_INSTRUCTIONS,
    templateVersion: 1,
    capabilities: [],
    status: "provisioning",
  };
}

/** Re-derive under the same authority and model locks at apply, never accept a template override. */
export async function reviewedCreation(core: Core, tx: Tx, input: unknown): Promise<TeamAgentInput> {
  const parsed = DelegationReview.safeParse(input);
  if (!parsed.success || parsed.data.change.operation !== "create") throw changed();
  const { requester, unitId, change } = parsed.data;
  const live = await delegatedCreation(core, tx, requester, { operation: "create", unitId, ...change.after });
  if (canonicalJson(live) !== canonicalJson(change)) throw changed();
  return {
    ...live.after,
    username: live.username,
    instructions: live.instructions,
    modelProvider: live.modelProvider,
    modelId: live.modelId,
    unit: await creationUnit(tx, unitId),
    ownerUserId: live.owner?.id ?? null,
    capabilities: { ...capabilities },
  };
}
