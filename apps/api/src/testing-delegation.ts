import { setTimeout as delay } from "node:timers/promises";
import {
  ConversationKind,
  CreatePermissionRuleRequest,
  CreatePersonalBotResponse,
  DelegationMandate,
  DelegationMandates,
  DelegationPolicyRevision,
  type DelegationSelection,
  delegationConfirmationChoices,
  delegationRuleChoices,
  Id,
  PermissionRule,
  PRIVATE_CONFIRMATION_HEADER,
  type PrivateAction,
  PrivateActionProof,
  privateAction,
} from "@ocw/contracts";
import { sql } from "drizzle-orm";
import { finishFixtureTurns, type TestClient } from "./testing";
import { seedPlan } from "./testing-ai";
import { type Fixture, ok } from "./testing-tool-approvals";
import { invite } from "./testing-workzone";

/** Exercise the real private-action service, using only the isolated fixture identity. */
export async function privateChange(
  actor: TestClient,
  action: PrivateAction,
  password = "correct-horse-battery",
) {
  const response = await actor.request("POST", "/api/v1/me/private-actions", {
    action,
    currentPassword: password,
  });
  if (response.status !== 200) throw new Error(`Private confirmation refused (${response.status})`);
  return { headers: { [PRIVATE_CONFIRMATION_HEADER]: PrivateActionProof.parse(response.body).proof } };
}
export async function ownDelegationBot(f: Pick<Fixture, "orgA" | "su">, client: TestClient) {
  const response = await client.request("POST", "/api/v1/agents/personal", {});
  const { agent, dmId } = CreatePersonalBotResponse.parse(response.body);
  // Stand in for the provisioning-only cell acknowledgement. No synthetic authority, turn or vote.
  await f.su.query(
    "update app.agents set status='ready' where organization_id=$1 and scope='personal' and id=$2",
    [f.orgA, agent.id],
  );
  return { agentId: agent.id, dmId };
}
export async function directDelegationRule(
  f: Fixture,
  subjectKind: "user" | "agent",
  subjectId: string,
  scopeUnitId: string | null,
  permission: string,
  effect: "allow" | "deny" = "allow",
  tool: string | null = null,
) {
  const path = "/api/v1/permission-rules";
  const rule = CreatePermissionRuleRequest.parse({
    subjectKind,
    subjectId,
    scopeUnitId,
    permission,
    effect,
    pathPrefix: null,
    tool,
  });
  const { revision } = DelegationPolicyRevision.parse(
    (await f.victor.request("GET", `${path}/delegation-revision`)).body,
  );
  const options =
    effect === "allow"
      ? await privateChange(
          f.victor,
          await privateAction("delegation.rule", f.orgA, revision, delegationRuleChoices(rule)),
        )
      : {};
  const result = await f.victor.request("POST", path, rule, options);
  if (result.status !== 200) throw new Error(`Rule refused (${result.status})`);
  return PermissionRule.parse(result.body);
}
export async function grantDelegation(
  f: Fixture,
  requesterId: string,
  agentId: string,
  unitId: string | null,
  operation: "create" | "configure" = "create",
) {
  const rules = [];
  for (const subject of ["user", "agent"] as const) {
    const id = subject === "user" ? requesterId : agentId;
    for (const permission of ["bot.delegate_propose", `bot.delegate_${operation}`])
      rules.push(await directDelegationRule(f, subject, id, unitId, permission));
  }
  if (operation === "configure" || unitId)
    rules.push(
      await directDelegationRule(
        f,
        "agent",
        agentId,
        unitId,
        operation === "configure" ? "bot.configure" : "bot.manage_unit",
      ),
    );
  return rules;
}

/** V0. Real people, two organizations and distinct private resources. No synthetic votes or grants. */
export async function delegationActors(f: Fixture) {
  const join = (name: string) =>
    invite(f.stack, f.victor, `${name.toLowerCase()}@delegation.test`, name, "standard");
  const riley = await join("Riley");
  const remi = await join("Remi");
  const kit = await join("Kit");
  const ownerBot = await ownDelegationBot(f, f.sam);
  const blockedBot = await ownDelegationBot(f, riley.client);
  await f.su.query("update app.agents set status='disabled' where organization_id=$1 and id=$2", [
    f.orgA,
    blockedBot.agentId,
  ]);
  const group = await ok(
    f.sam.request("POST", "/api/v1/dms", {
      participants: [riley.userId, kit.userId].map((id) => ({ kind: "user", id })),
    }),
  );
  // Group archive has no write route. Exercise the stored, non-postable state.
  const archivedGroup = Id.parse(group.id);
  const archived = await f.su.query(
    "update app.conversations set archived_at=clock_timestamp() where organization_id=$1 and id=$2 and kind=$3",
    [f.orgA, archivedGroup, ConversationKind.enum.group],
  );
  if (archived.rowCount !== 1) throw new Error("Expected a new group conversation");
  const privateChannel = Id.parse(
    (await ok(f.sam.request("POST", "/api/v1/channels", { name: "delegation-tests", visibility: "private" })))
      .id,
  );
  await seedPlan(f.eve);
  const other = await ownDelegationBot({ ...f, orgA: f.orgB }, f.eve);
  await ok(
    f.eve.request("POST", `/api/v1/conversations/${other.dmId}/messages`, { body: "An independent record" }),
  );
  return {
    riley,
    remi,
    kit,
    ownerBot,
    blockedBot,
    archivedGroup,
    privateChannel,
    other,
    owner: { client: f.sam, userId: f.samId },
    admin: { client: f.victor, userId: f.victorId },
    denied: { client: f.dana, userId: f.danaId },
    lead: { client: f.marta, userId: f.martaId },
    teamBot: f.keeperId,
  };
}

export async function delegationCheckpoints(f: Fixture, events: string[]) {
  const { rows } = await f.su.query<{ allowed: number; denied: number; charged: number; audited: number }>(
    `select count(*) filter(where decision='allowed')::int as allowed,
    count(*) filter(where decision='denied')::int as denied,
    (select coalesce(sum(tool_calls),0)::int from app.agent_turns where organization_id=$1 and event_id=any($2::uuid[])) charged,
    (select count(*)::int from app.audit_events where organization_id=$1 and action='bot.tool_call' and metadata->>'eventId'=any($2::text[])) audited
    from app.agent_tool_calls where organization_id=$1 and event_id=any($2::uuid[])`,
    [f.orgA, events],
  );
  return rows[0];
}

export async function realMandate(
  f: Fixture,
  options: {
    owner?: { client: TestClient; userId: string };
    selection?: DelegationSelection;
    bot?: { agentId: string; dmId: string };
    fields?: ("name" | "description")[];
  } = {},
) {
  const owner = options.owner ?? { client: f.marta, userId: f.martaId };
  const bot = options.bot ?? (await ownDelegationBot(f, owner.client));
  const selection = options.selection ?? { operation: "create" as const, unitId: f.salesEast };
  const route = "/api/v1/delegations";
  const request = DelegationMandate.parse(
    await ok(
      owner.client.request("POST", route, {
        agentId: bot.agentId,
        selection,
        fields: options.fields ?? ["name", "description"],
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      }),
    ),
  );
  const rules = await grantDelegation(f, owner.userId, bot.agentId, request.unitId, selection.operation);
  const review = DelegationMandates.parse(await ok(f.victor.request("GET", `${route}/review`))).items.find(
    (item) => item.id === request.id,
  );
  if (!review?.permissionsReady) throw new Error("Fixture lacks an effective permission");
  const proof = await privateChange(
    f.victor,
    await privateAction(
      "delegation.confirm",
      request.id,
      review.revision,
      delegationConfirmationChoices(review),
    ),
  );
  const active = DelegationMandate.parse(
    await ok(
      f.victor.request(
        "POST",
        `${route}/${request.id}/confirm`,
        { revision: review.revision, commitment: review.commitment },
        proof,
      ),
    ),
  );
  return { ...bot, owner, rules, mandate: active };
}

/** Real authenticated human post and delivery, including the server's private source binding. */
export async function delegatedEvent(
  f: Fixture,
  pair: { owner: { client: TestClient }; agentId: string; dmId: string },
) {
  await finishFixtureTurns(f.stack, f.su, pair.dmId);
  const msg = await ok(
    pair.owner.client.request("POST", `/api/v1/conversations/${pair.dmId}/messages`, {
      body: "Please review the proposed change.",
    }),
  );
  const [event] = (
    await f.su.query<{ event_id: string }>(
      "select event_id from app.agent_turns where organization_id=$1 and agent_id=$2 and message_id=$3",
      [f.orgA, pair.agentId, msg.id],
    )
  ).rows;
  if (!event) throw new Error("Missing owner turn");
  return { agentId: pair.agentId, eventId: event.event_id };
}

/** A real application-role transaction holds a resource while two ordinary HTTP
 * calls queue on it. Wait for the database lock graph, including indirect
 * waiters. Only after both calls are in flight may the parent transaction end. */
export async function orderedDelegationCalls<A extends { status: number }, B extends { status: number }>(
  f: Pick<Fixture, "orgA" | "samId" | "su"> & { stack: { built: Pick<Fixture["stack"]["built"], "core"> } },
  lock: "policy" | { message: string },
  calls: readonly [() => Promise<A>, () => Promise<B>],
): Promise<[A, B]> {
  const pending: Promise<unknown>[] = [];
  const returned = new Map<number, number>();
  function start<T extends { status: number }>(n: number, request: () => Promise<T>) {
    const task = request();
    pending.push(task);
    void task.then(
      (r) => returned.set(n, r.status),
      () => returned.set(n, 0),
    );
    return task;
  }
  const wait = async (pid: number, n: number) => {
    const until = Date.now() + 15000;
    do {
      if (returned.size)
        throw new Error(`Call finished before barrier ${n} with status ${[...returned.values()].join(",")}`);
      const { rows } = await f.su.query<{ waiting: number }>(
        `with recursive blockers(pid) as (
    select $1::int
    union
    select a.pid from pg_stat_activity a join blockers b on b.pid=any(pg_blocking_pids(a.pid))
    where a.datname=current_database() and a.usename='ocw_app' and a.wait_event_type='Lock'
   ) select count(*)::int waiting from blockers where pid<>$1`,
        [pid],
      );
      if (rows[0]?.waiting === n) return;
      await delay(25);
    } while (Date.now() < until);
    throw new Error(`Missing database waiter at barrier ${n}`);
  };
  try {
    const { first, second } = await f.stack.built.core.db.withTenant(
      { organizationId: f.orgA, userId: f.samId },
      async (tx) => {
        const [gate] = (await tx.execute(sql`select pg_backend_pid() pid,current_user as role`)).rows;
        if (gate?.role !== "ocw_app" || typeof gate.pid !== "number")
          throw new Error("Expected the application role");
        if (lock === "policy")
          await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`delegation:${f.orgA}`},0))`);
        else {
          const held = await tx.execute(sql`select id from app.messages where id=${lock.message} for update`);
          if (held.rows.length !== 1) throw new Error("Source row unavailable");
        }
        const first = start(1, calls[0]);
        await wait(gate.pid, 1);
        const second = start(2, calls[1]);
        await wait(gate.pid, 2);
        return { first, second };
      },
    );
    const results = await Promise.all([first, second]);
    if (results.some((r) => r.status >= 500))
      throw new Error(`Concurrent request failed (${results.map((r) => r.status).join(", ")})`);
    return results;
  } finally {
    await Promise.allSettled(pending);
  }
}

/** Each canary must first appear on its intended audience. Failure messages
 * contain indexes only. Do not send a response, even a synthetic one, to CI. */
export function assertDelegationContainment(
  controls: readonly { marker: string; visible: unknown }[],
  outputs: Record<string, unknown>,
) {
  if (!controls.length || !Object.keys(outputs).length) throw new Error("Missing containment evidence");
  const probes = new Set<string>();
  for (const [index, { marker, visible }] of controls.entries()) {
    if (marker.length < 8 || probes.has(marker) || !JSON.stringify(visible)?.includes(marker))
      throw new Error(`Missing positive control ${index}`);
    probes.add(marker);
  }
  for (const [index, output] of Object.values(outputs).entries()) {
    const text = JSON.stringify(output);
    if (!text) throw new Error(`Missing output ${index}`);
    for (const probe of probes) {
      if (
        [probe, encodeURIComponent(probe), Buffer.from(probe).toString("base64url")].some((value) =>
          text.includes(value),
        )
      )
        throw new Error(`Protected value in output ${index}`);
    }
  }
}
