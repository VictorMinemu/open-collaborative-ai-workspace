import { randomUUID } from "node:crypto";
import { type ConnectorBridgeGrant, WORK_SESSION_GRAINS as G } from "@ocw/contracts";
import { beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import {
  auditRows,
  authorize,
  type ConnectorsStack,
  callback,
  connectionRow,
  fakeStats,
  type Json,
  join,
  ok,
  registerConnector,
} from "../../testing-connectors";
import { eventually } from "../../testing-device";
import {
  type BridgeHost,
  type BridgeLease,
  bridgeToolName,
  callBridgeTool,
  completeBridgePrompt,
  connectBridgeAccount,
  connectorBridgeFixture,
  connectSecondAccount,
  grantOf,
  startBridgePrompt,
} from "../../testing-work-connectors";
import { grantSessionActions } from "../../testing-work-session-core";
import { invite, setAudience, startSession, workPromptIntent } from "../../testing-workzone";

/**
 * Phase 07.42-12 (ADR-0117 §1, §2; D-02, D-05, R-02): several people in one session. Each prompt has its own author's
 * accounts and nobody else's, and only a steer the author wrote and sent keeps them for the rest of the turn. Ana and
 * Ben share the session, Carla owns the device, and each of the three has an account of their own on `CRM`.
 */
const fixture = connectorBridgeFixture();
let s: ConnectorsStack;
let ana: TestClient;
let anaId: string;
let ben: TestClient;
let benId: string;
let host: BridgeHost;
/** A second service. Of the people here only Ana has an account on it. */
let mail: Json;
const subjects: Record<"ana" | "ben" | "carla", string> = { ana: "", ben: "", carla: "" };

const subjectOf = (row: Json | undefined) => {
  const subject = String(row?.account_label).split("@")[0] as string;
  expect(subject).toMatch(/^sub_/);
  return subject;
};

beforeAll(async () => {
  ({ s, ana, anaId } = fixture());
  const { server } = fixture();
  [ben, benId] = await join(s, "ben@example.test", "Ben Ortiz");
  const { client: carla, userId: carlaId } = await invite(
    s.stack,
    s.victor,
    "carla@example.test",
    "Carla Vidal",
    "developer",
  );
  await connectBridgeAccount(s, ben, server.id);
  await connectBridgeAccount(s, carla, server.id);
  mail = await registerConnector(s, { name: "Mail" });
  await connectBridgeAccount(s, ana, mail.id);
  subjects.ana = subjectOf(await connectionRow(s, anaId, server.id));
  subjects.ben = subjectOf(await connectionRow(s, benId, server.id));
  subjects.carla = subjectOf(await connectionRow(s, carlaId, server.id));
  expect(new Set(Object.values(subjects)).size).toBe(3);

  host = await fixture().host({}, carla, [anaId, benId]);
  // The fixture's hello is from a daemon that cannot steer.
  await s.su.query(
    `update app.devices set runtime_info = (select jsonb_agg(r || '{"steer":1}') from jsonb_array_elements(runtime_info) r)
      where id = $1`,
    [host.deviceId],
  );
  for (const userId of [anaId, benId]) await grantSessionActions(s.victor, userId, [G.QUEUE, G.STEER]);
}, 180_000);

const calls = async () => (await fakeStats(s)).mcpCalls;
const names = (grant: ConnectorBridgeGrant) => grant.tools.map((t) => t.name).sort();
const generationOf = async (sessionId: string): Promise<string | null> =>
  (await s.su.query("select connector_generation g from app.work_sessions where id = $1", [sessionId]))
    .rows[0].g;

/** Who the service says is calling. */
async function whoami(lease: BridgeLease, name = fixture().tool(), args: Json = {}) {
  const response = await callBridgeTool(host.device, lease, name, args);
  expect(response).toMatchObject({ status: "ok", isError: false });
  return (JSON.parse((response as { content: string }).content) as { subject: string }).subject;
}
/** Refused by the API itself: nothing reached the service. */
async function unavailable(lease: BridgeLease) {
  const before = await calls();
  expect(await callBridgeTool(host.device, lease, fixture().tool())).toEqual({ status: "unavailable" });
  expect(await calls()).toBe(before);
}

/** An idle session of Ana's where Ben may prompt too. */
async function shared(): Promise<string> {
  const id = await startSession(ana, host.device, host.projectId);
  await setAudience(ana, id, { kind: "people", userIds: [benId] });
  return id;
}

/** `author` writes a prompt while a turn runs and `by` steers it in. The device has not confirmed the join yet. */
async function steer(sessionId: string, author: TestClient, by = author) {
  const queued = await ok((await workPromptIntent(author, sessionId, { body: "Look again" })).send());
  expect(queued.status).toBe("queued");
  await ok((await workPromptIntent(by, sessionId, { steer: queued.id })).send());
  const command = await host.device.command("prompt", sessionId);
  expect(command.payload).toMatchObject({ promptId: queued.id, delivery: "steer" });
  host.device.ack(command.id);
  return { promptId: queued.id as string, payload: command.payload as Json };
}
async function joined(lease: BridgeLease, promptId: string) {
  host.device.event(lease.sessionId, { type: "prompt.steered", promptId, intoPromptId: lease.promptId });
  await eventually(
    async () =>
      (await s.su.query("select status from app.work_prompts where id = $1", [promptId])).rows[0]?.status ===
      "running",
  );
}
/** Where the frames of a steer that ends a lease arrived. */
function framesOf(lease: BridgeLease, steerId: string) {
  const frames = host.frames.map((f) => JSON.parse(f) as Json);
  return {
    revoke: frames.findIndex((f) => f.type === "connector.revoke" && f.generation === lease.generation),
    steer: frames.findIndex((f) => f.type === "command" && f.payload.promptId === steerId),
  };
}
/** The device lost the tools before it could read the text of the steer, and so did the server. */
async function endedBy(lease: BridgeLease, steered: { promptId: string; payload: Json }) {
  expect(steered.payload).not.toHaveProperty("connectors");
  const at = framesOf(lease, steered.promptId);
  expect(at.revoke).toBeGreaterThan(-1);
  expect(at.revoke).toBeLessThan(at.steer);
  expect(await generationOf(lease.sessionId)).toBeNull();
  await unavailable(lease);
}

describe("prompts of two people in one session", () => {
  it("each have their own author's tools and accounts, and the audit says whose", async () => {
    const { server, tool } = fixture();
    const mailTool = bridgeToolName(mail);
    const first = await startBridgePrompt(s, host, ana, await shared());
    const anas = grantOf(first);
    expect(names(anas.grant)).toEqual(expect.arrayContaining([tool(), mailTool]));
    expect(await whoami(anas.lease)).toBe(subjects.ana);
    await completeBridgePrompt(s, host, anas.lease);

    const second = await startBridgePrompt(s, host, ben, first.sessionId);
    const bens = grantOf(second);
    expect(names(bens.grant)).toContain(tool());
    expect(names(bens.grant)).not.toContain(mailTool);
    // The device keeps a runtime's tool server by digest: Ana's work left running must not reach Ben's grant.
    expect(bens.grant.digest).not.toBe(anas.grant.digest);
    expect(await whoami(bens.lease)).toBe(subjects.ben);
    // Ana's lease stays dead while Ben's prompt runs, also with Ben's generation.
    await unavailable(anas.lease);
    await unavailable({ ...anas.lease, generation: bens.lease.generation });
    const before = await calls();
    expect(await callBridgeTool(host.device, bens.lease, mailTool)).toEqual({ status: "invalid" });
    expect(await calls()).toBe(before);
    await completeBridgePrompt(s, host, bens.lease);

    const third = grantOf(await startBridgePrompt(s, host, ana, first.sessionId));
    expect(await whoami(third.lease)).toBe(subjects.ana);
    expect(third.grant.digest).toBe(anas.grant.digest);

    const audits = (await auditRows(s, s.orgA, ["work_session.connector_call"])).filter(
      (r) => r.resource_id === first.sessionId && r.metadata.outcome === "ok",
    );
    const anasAccount = (await connectionRow(s, anaId, server.id))?.id;
    const bensAccount = (await connectionRow(s, benId, server.id))?.id;
    expect(audits.map((r) => [r.user_id, r.metadata.promptId, r.metadata.accountId])).toEqual([
      [anaId, anas.lease.promptId, anasAccount],
      [benId, bens.lease.promptId, bensAccount],
      [anaId, third.lease.promptId, anasAccount],
    ]);
  });

  it("offer a shared account to the people it is shared with, and never another person's own", async () => {
    const drive = await registerConnector(s, { name: "Drive" });
    const attic = await registerConnector(s, { name: "Attic" });
    const share = async (server: Json, label: string, userIds: string[]) => {
      const start = await ok(
        s.victor.request("POST", `/api/v1/connectors/${server.id}/accounts`, {
          label,
          audience: { kind: "people", userIds },
        }),
      );
      expect((await callback(s, await authorize(s, start.authorizeUrl), s.victor)).status).toBe(302);
      const { rows } = await s.su.query(
        "select * from app.connector_accounts where server_id = $1 and label = $2",
        [server.id, label],
      );
      return subjectOf(rows[0]);
    };
    const office = await share(drive, "Office", [anaId, benId]);
    await share(attic, "Only Ana", [anaId]);
    const own = subjectOf(await connectSecondAccount(s, ana, drive.id, "Ana private"));
    await eventually(
      async () =>
        (
          await s.su.query("select 1 from app.mcp_servers where id = any($1) and status = 'ready'", [
            [drive.id, attic.id],
          ])
        ).rows.length === 2,
    );

    const first = await startBridgePrompt(s, host, ana, await shared());
    const anas = grantOf(first);
    const driveTool = bridgeToolName(drive);
    expect(names(anas.grant)).toEqual(expect.arrayContaining([driveTool, bridgeToolName(attic)]));
    expect(await whoami(anas.lease, driveTool, { ocw_account: "Ana private" })).toBe(own);
    expect(await whoami(anas.lease, driveTool, { ocw_account: "Office" })).toBe(office);
    await completeBridgePrompt(s, host, anas.lease);

    const bens = grantOf(await startBridgePrompt(s, host, ben, first.sessionId));
    expect(names(bens.grant)).toContain(driveTool);
    expect(names(bens.grant)).not.toContain(bridgeToolName(attic));
    expect(JSON.stringify(bens.grant)).not.toContain("Ana private");
    expect(await whoami(bens.lease, driveTool)).toBe(office);
    // Not even by its name, which Ben can read in the session.
    const before = await calls();
    expect(
      await callBridgeTool(host.device, bens.lease, driveTool, { ocw_account: "Ana private" }),
    ).toMatchObject({ status: "refused", code: "account_not_found" });
    expect(await calls()).toBe(before);
  });

  it("never get a bot's own account, on a service of theirs or on another", async () => {
    const { server, tool } = fixture();
    const desk = await registerConnector(s, { name: "Desk" });
    const bot = await ok(
      s.victor.request("POST", "/api/v1/agents", {
        name: "Atlas",
        username: "atlas",
        instructions: "You help.",
        modelProvider: "mock",
        modelId: "mock-1",
      }),
    );
    const bots: string[] = [];
    for (const { id } of [server, desk]) {
      const start = await ok(s.victor.request("POST", `/api/v1/agents/${bot.id}/connectors/${id}/connect`));
      expect((await callback(s, await authorize(s, start.authorizeUrl), s.victor)).status).toBe(302);
      const { rows } = await s.su.query(
        "select * from app.connector_accounts where custody = 'bot' and agent_id = $1 and server_id = $2",
        [bot.id, id],
      );
      expect(rows[0]).toMatchObject({ status: "connected" });
      bots.push(subjectOf(rows[0]));
    }
    await eventually(
      async () =>
        (await s.su.query("select status from app.mcp_servers where id = $1", [desk.id])).rows[0].status ===
        "ready",
    );
    const sessionId = await shared();
    for (const [author, subject] of [
      [ana, subjects.ana],
      [ben, subjects.ben],
    ] as const) {
      const { grant, lease } = grantOf(await startBridgePrompt(s, host, author, sessionId));
      expect(names(grant)).not.toContain(bridgeToolName(desk));
      // One account to use, so nothing to choose from.
      expect(JSON.stringify(grant.tools.find((t) => t.name === tool()))).not.toContain("ocw_account");
      const caller = await whoami(lease);
      expect(caller).toBe(subject);
      expect(bots).not.toContain(caller);
      expect(await callBridgeTool(host.device, lease, bridgeToolName(desk))).toEqual({ status: "invalid" });
      await completeBridgePrompt(s, host, lease);
    }
  });
});

describe("a steer into Ana's running turn", () => {
  it("keeps her tools when it is her own: the same grant, and calls before and after the join", async () => {
    const first = await startBridgePrompt(s, host, ana, await shared());
    const { grant, lease } = grantOf(first);
    for (let i = 0; i < 2; i++) {
      const again = await steer(lease.sessionId, ana);
      expect(again.payload.connectors).toEqual(grant);
      expect(await generationOf(lease.sessionId)).toBe(lease.generation);
      expect(await whoami(lease)).toBe(subjects.ana);
      await joined(lease, again.promptId);
      expect(await whoami(lease)).toBe(subjects.ana);
      // The lease is the turn's. The steer's own id opens nothing.
      await unavailable({ ...lease, promptId: again.promptId });
      expect(framesOf(lease, again.promptId).revoke).toBe(-1);
    }
    await completeBridgePrompt(s, host, lease);
    await unavailable(lease);
  });

  it("takes them away when it is Ben's, before his text is out, and her next steer does not bring them back", async () => {
    const first = await startBridgePrompt(s, host, ana, await shared());
    const { lease } = grantOf(first);
    expect(await whoami(lease)).toBe(subjects.ana);
    const bens = await steer(lease.sessionId, ben);
    await endedBy(lease, bens);
    await joined(lease, bens.promptId);
    await unavailable(lease);
    await unavailable({ ...lease, promptId: bens.promptId });

    const hers = await steer(lease.sessionId, ana);
    expect(hers.payload).not.toHaveProperty("connectors");
    expect(await generationOf(lease.sessionId)).toBeNull();
    await unavailable(lease);

    for (const promptId of [hers.promptId, bens.promptId, lease.promptId])
      await completeBridgePrompt(s, host, { ...lease, promptId });
    const next = grantOf(await startBridgePrompt(s, host, ana, lease.sessionId));
    expect(next.lease.generation).not.toBe(lease.generation);
    expect(await whoami(next.lease)).toBe(subjects.ana);
    await unavailable(lease);
  });

  it("takes them away when she sends Ben's text, and when Ben sends hers", async () => {
    for (const [author, by] of [
      [ben, ana],
      [ana, ben],
    ] as const) {
      const { lease } = grantOf(await startBridgePrompt(s, host, ana, await shared()));
      await endedBy(lease, await steer(lease.sessionId, author, by));
    }
  });

  it("never answers a call of hers that was still waiting when Ben's steer arrived", async () => {
    const { lease } = grantOf(await startBridgePrompt(s, host, ana, await shared()));
    const before = await calls();
    s.fake.setScenario({ slow_mcp_ms: 1_500 });
    const late = {
      type: "connector.call",
      ...lease,
      requestId: randomUUID(),
      name: fixture().tool(),
      arguments: {},
    };
    host.device.send(late);
    await eventually(async () => (await calls()) > before);
    await endedBy(lease, await steer(lease.sessionId, ben));
    s.fake.setScenario({});
    await eventually(async () => {
      const { rows } = await s.su.query(
        "select 1 from app.audit_events where action = 'work_session.connector_call' and metadata->>'promptId' = $1",
        [lease.promptId],
      );
      return rows.length === 1;
    });
    expect(host.frames.join("\n")).not.toContain(late.requestId);
  });
});
