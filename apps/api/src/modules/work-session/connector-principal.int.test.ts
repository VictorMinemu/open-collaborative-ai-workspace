import { randomUUID } from "node:crypto";
import { type ConnectorBridgeCapability, WorkSessionStatus } from "@ocw/contracts";
import { deviceCommands, type Tx } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { mcpFixture } from "../../testing-workspace-mcp";
import type { DeviceCommandRow } from "../device";

/** Phase 07.42-05 (ADR-0117 §1, §2; R-05): whose accounts a Work Zone prompt acts with, and its own generation. */
const setup = mcpFixture();
const bridge: ConnectorBridgeCapability = { version: 1, runtimes: ["claude-code"] };

type Lease = { sessionId: string; promptId: string; generation: string };

function here() {
  const w = setup();
  const { f, ref } = w;
  const { core, workSession } = f.stack.built;
  const inTenant = <T>(run: (tx: Tx) => Promise<T>, organizationId = f.orgA, userId: string | null = null) =>
    core.db.withTenant({ organizationId, userId }, run);
  const resolve = (lease: Lease, device = ref, userId: string | null = null) =>
    inTenant((tx) => workSession.resolveConnectorPrincipal(tx, device, lease), device.organizationId, userId);
  const command = (sessionId: string, kind: "prompt" | "session.start") =>
    inTenant(async (tx) => {
      const [row] = await tx
        .select()
        .from(deviceCommands)
        .where(and(eq(deviceCommands.workSessionId, sessionId), eq(deviceCommands.kind, kind)));
      if (!row) throw Error(`No ${kind} command`);
      return row as DeviceCommandRow;
    });
  const grant = (
    cmd: DeviceCommandRow,
    capability: ConnectorBridgeCapability | undefined = bridge,
    device = ref,
  ) =>
    inTenant(
      (tx) => workSession.grantConnectorGeneration(tx, device, cmd, capability),
      device.organizationId,
    );
  const generations = async (sessionId: string) =>
    (
      await f.su.query("select connector_generation, mcp_generation from app.work_sessions where id=$1", [
        sessionId,
      ])
    ).rows[0] as { connector_generation: string | null; mcp_generation: string | null };
  /** A running prompt with a connector generation of its own. */
  const bound = async (opened: Promise<Lease>) => {
    const workspace = await opened;
    const granted = await grant(await command(workspace.sessionId, "prompt"));
    if (!granted) throw Error("No connector generation");
    return { workspace, lease: { ...workspace, generation: granted.generation }, granted };
  };
  return { ...w, inTenant, resolve, command, grant, generations, bound, workSession };
}

describe("the connector principal of a Work Zone prompt", () => {
  it("is the prompt's author, under the connector generation alone", async () => {
    const h = here();
    const { workspace, lease, granted } = await h.bound(h.open());
    expect(granted).toEqual({
      kind: "work_prompt",
      organizationId: h.f.orgA,
      authorUserId: h.f.samId,
      requesterUserId: h.f.samId,
      sponsorAgentId: null,
      workSessionId: lease.sessionId,
      promptId: lease.promptId,
      deviceId: h.ref.deviceId,
      generation: lease.generation,
      tainted: false,
      permissionMode: "default",
    });
    expect(await h.resolve(lease)).toEqual(granted);
    // The account is chosen in the author's own transaction, and in nobody else's.
    expect(await h.resolve(lease, h.ref, h.f.samId)).toEqual(granted);
    expect(await h.resolve(lease, h.ref, h.f.victorId)).toBeNull();
    // The two bridges never share a lease, in either direction.
    expect(await h.resolve(workspace)).toBeNull();
    const ocw = (generation: string) =>
      h.inTenant((tx) => h.workSession.resolveMcpPrincipal(tx, h.ref, { ...workspace, generation }));
    expect(await ocw(workspace.generation)).not.toBeNull();
    expect(await ocw(lease.generation)).toBeNull();
    expect(await h.generations(lease.sessionId)).toEqual({
      connector_generation: lease.generation,
      mcp_generation: workspace.generation,
    });
  });

  it("refuses a changed lease, another device, another owner and another organization", async () => {
    const h = here();
    const { lease } = await h.bound(h.open());
    for (const changed of [
      { generation: randomUUID() },
      { promptId: randomUUID() },
      { sessionId: randomUUID() },
    ])
      expect(await h.resolve({ ...lease, ...changed })).toBeNull();
    for (const changed of [
      { deviceId: randomUUID() },
      { ownerUserId: h.f.samId },
      { organizationId: h.f.orgB },
    ])
      expect(await h.resolve(lease, { ...h.ref, ...changed })).toBeNull();
    // A tenant of another organization that forges this device's reference reads nothing either.
    expect(
      await h.inTenant((tx) => h.workSession.resolveConnectorPrincipal(tx, h.ref, lease), h.f.orgB),
    ).toBeNull();
  });

  it("keeps a turn that waits for a native approval, and only that turn", async () => {
    const h = here();
    const { su } = h.f;
    const { lease, granted } = await h.bound(h.open());
    const view = (l = lease, userId: string | null = null) =>
      h.inTenant(async (tx) => (await h.workSession.connectorTurnView(tx, l))?.turn, h.f.orgA, userId);
    const set = (status: string) =>
      su.query("update app.work_sessions set status=$2 where id=$1", [lease.sessionId, status]);
    for (const status of WorkSessionStatus.options) {
      await set(status);
      const alive = status === "running" || status === "waiting_approval";
      expect(await h.resolve(lease), status).toEqual(alive ? granted : null);
      expect(await view(), status).toEqual(alive ? { tainted: false } : null);
      // The state never makes an old lease good.
      expect(await h.resolve({ ...lease, generation: randomUUID() }), status).toBeNull();
      expect(await view({ ...lease, generation: randomUUID() }), status).toBeNull();
    }
    await set("waiting_approval");
    expect(await view(lease, h.f.samId)).toEqual({ tainted: false });
    // Text of somebody else ends it for the call and for whoever would decide it.
    await su.query(
      "insert into app.work_prompts(organization_id,work_session_id,author_user_id,body,status,position,steered_into) values($1,$2,$3,'Test direction','completed',3,$4)",
      [h.f.orgA, lease.sessionId, h.f.victorId, lease.promptId],
    );
    expect(await h.resolve(lease)).toBeNull();
    expect(await view()).toBeNull();
  });

  it("ends with the turn, the session, the author's right to prompt and the project", async () => {
    const h = here();
    const { su } = h.f;
    const { lease } = await h.bound(h.open());
    const flip = async (off: [string, unknown[]], on: [string, unknown[]]) => {
      await su.query(...off);
      expect(await h.resolve(lease), off[0]).toBeNull();
      await su.query(...on);
      expect(await h.resolve(lease), on[0]).not.toBeNull();
    };
    const prompt = "update app.work_prompts set status=$2 where id=$1";
    // A prompt still on its way to the device cannot call.
    await flip([prompt, [lease.promptId, "dispatched"]], [prompt, [lease.promptId, "running"]]);
    await flip([prompt, [lease.promptId, "completed"]], [prompt, [lease.promptId, "running"]]);
    const session = "update app.work_sessions set status=$2 where id=$1";
    await flip([session, [lease.sessionId, "idle"]], [session, [lease.sessionId, "running"]]);
    await flip(
      ["update app.projects set removed_at=clock_timestamp() where id=$1", [h.projectId]],
      ["update app.projects set removed_at=null where id=$1", [h.projectId]],
    );
    await flip(
      ["update app.devices set status='offline' where id=$1", [h.ref.deviceId]],
      ["update app.devices set status='online' where id=$1", [h.ref.deviceId]],
    );
    // Somebody else's text joined the turn: nobody's accounts answer for it.
    await su.query(
      "insert into app.work_prompts(organization_id,work_session_id,author_user_id,body,status,position,steered_into) values($1,$2,$3,'Test direction','completed',3,$4)",
      [h.f.orgA, lease.sessionId, h.f.victorId, lease.promptId],
    );
    await flip(
      ["update app.work_prompts set author_user_id=$2 where steered_into=$1", [lease.promptId, h.f.victorId]],
      ["update app.work_prompts set author_user_id=$2 where steered_into=$1", [lease.promptId, h.f.samId]],
    );
    await su.query("update app.work_sessions set mcp_tainted=true where id=$1", [lease.sessionId]);
    expect((await h.resolve(lease))?.tainted).toBe(true);
    await su.query(
      "update app.work_session_grants set revoked_at=clock_timestamp() where work_session_id=$1 and subject_id=$2",
      [lease.sessionId, h.f.samId],
    );
    expect(await h.resolve(lease)).toBeNull();
  });

  it("acts as the sponsor of a bot's prompt and names the person who asked the bot", async () => {
    const h = here();
    const { lease } = await h.bound(h.sponsored());
    const expected = {
      authorUserId: h.f.victorId,
      requesterUserId: h.f.samId,
      sponsorAgentId: h.f.keeperId,
    };
    expect(await h.resolve(lease)).toMatchObject(expected);
    expect(await h.resolve(lease, h.ref, h.f.victorId)).toMatchObject(expected);
    expect(await h.resolve(lease, h.ref, h.f.samId)).toBeNull();
    await h.f.su.query(
      "update app.agent_turns set stopped_at=clock_timestamp() where event_id=(select origin_event_id from app.bot_work_sessions where work_session_id=$1)",
      [lease.sessionId],
    );
    expect(await h.resolve(lease)).toBeNull();
  });

  it("refuses a bot's prompt that no allowed call of that bot's own accounts for", async () => {
    const h = here();
    const { lease } = await h.bound(h.sponsored());
    const call = "from app.work_prompts p where p.id=$1 and c.id=p.operation_id";
    for (const [wrong, right] of [
      ["decision='denied'", "decision='allowed'"],
      ["tool='ocw_work_session_read'", "tool='ocw_work_session_start'"],
      ["agent_id=gen_random_uuid()", `agent_id='${h.f.keeperId}'`],
      ["user_id=gen_random_uuid()", `user_id='${h.f.samId}'`],
    ] as const) {
      await h.f.su.query(`update app.agent_tool_calls c set ${wrong} ${call}`, [lease.promptId]);
      expect(await h.resolve(lease), wrong).toBeNull();
      await h.f.su.query(`update app.agent_tool_calls c set ${right} ${call}`, [lease.promptId]);
      expect(await h.resolve(lease), right).not.toBeNull();
    }
    await h.f.su.query(`delete from app.agent_tool_calls c using ${call.slice(5)}`, [lease.promptId]);
    expect(await h.resolve(lease)).toBeNull();
  });

  it("refuses an agent's prompt that nobody sponsors", async () => {
    const h = here();
    const { lease } = await h.bound(h.open(true));
    await h.f.su.query("update app.work_prompts set author_agent_id=$2 where id=$1", [
      lease.promptId,
      h.f.keeperId,
    ]);
    expect(await h.resolve(lease)).toBeNull();
  });
});

describe("a session that got an answer from a service", () => {
  const marks = async (h: ReturnType<typeof here>, sessionId: string) =>
    (
      await h.f.su.query(
        "select mcp_tainted, tainted_at is not null as at from app.work_sessions where id=$1",
        [sessionId],
      )
    ).rows[0];

  it("is marked by its own organization and device only, and taints the prompt", async () => {
    const h = here();
    const { lease, granted } = await h.bound(h.open());
    const taint = (principal = granted, organizationId = h.f.orgA) =>
      h.inTenant((tx) => h.workSession.taintConnectorSession(tx, principal), organizationId);
    await expect(taint(granted, h.f.orgB)).rejects.toThrow("not found");
    await expect(taint({ ...granted, deviceId: randomUUID() })).rejects.toThrow("not found");
    expect(await marks(h, lease.sessionId)).toEqual({ mcp_tainted: false, at: false });
    await taint();
    await taint();
    expect(await marks(h, lease.sessionId)).toEqual({ mcp_tainted: true, at: false });
    expect((await h.resolve(lease))?.tainted).toBe(true);
  });

  it("is marked as a bot's session when a bot started it", async () => {
    const h = here();
    const { lease, granted } = await h.bound(h.sponsored());
    await h.inTenant((tx) => h.workSession.taintConnectorSession(tx, granted));
    expect(await marks(h, lease.sessionId)).toEqual({ mcp_tainted: true, at: true });
  });
});

describe("the connector generation", () => {
  it("is new for every prompt command and absent for anything else", async () => {
    const h = here();
    const { lease } = await h.bound(h.open());
    const prompt = await h.command(lease.sessionId, "prompt");
    const again = await h.grant(prompt);
    expect(again?.generation).toMatch(/^[0-9a-f-]{36}$/);
    expect(again?.generation).not.toBe(lease.generation);
    expect(await h.resolve(lease)).toBeNull();

    // A start, a device without the bridge and another device leave the current generation alone.
    expect(await h.grant(await h.command(lease.sessionId, "session.start"))).toBeNull();
    expect(await h.grant(prompt, { version: 1, runtimes: ["codex"] })).toBeNull();
    expect(await h.grant(prompt, bridge, { ...h.ref, deviceId: randomUUID() })).toBeNull();
    expect(await h.grant(prompt, bridge, { ...h.ref, organizationId: h.f.orgB })).toBeNull();
    expect((await h.generations(lease.sessionId)).connector_generation).toBe(again?.generation);

    // A prompt that may not act gets no generation, and the earlier one is gone too.
    await h.f.su.query("update app.work_prompts set status='completed' where id=$1", [lease.promptId]);
    expect(await h.grant(prompt)).toBeNull();
    expect((await h.generations(lease.sessionId)).connector_generation).toBeNull();
  });

  it("is cleared only by the device and the generation that hold it", async () => {
    const h = here();
    const { workspace, lease } = await h.bound(h.open());
    const retire = (generation: string, device = h.ref, organizationId = h.f.orgA) =>
      h.inTenant(
        (tx) => h.workSession.retireConnectorGeneration(tx, device, lease.sessionId, generation),
        organizationId,
      );
    await retire(randomUUID());
    await retire(workspace.generation);
    await retire(lease.generation, { ...h.ref, deviceId: randomUUID() });
    await retire(lease.generation, h.ref, h.f.orgB);
    expect((await h.generations(lease.sessionId)).connector_generation).toBe(lease.generation);
    await retire(lease.generation);
    expect(await h.generations(lease.sessionId)).toEqual({
      connector_generation: null,
      mcp_generation: workspace.generation,
    });
  });
});

describe("whose tools a session start shows", () => {
  it("is the author of the next prompt, without a generation in the session", async () => {
    const h = here();
    const lease = await h.open();
    const start = await h.command(lease.sessionId, "session.start");
    const shown = (cmd = start, capability: ConnectorBridgeCapability | undefined = bridge, device = h.ref) =>
      h.inTenant(
        (tx) => h.workSession.connectorStartPrincipal(tx, device, cmd, capability),
        device.organizationId,
      );
    expect(await shown()).toMatchObject({
      authorUserId: h.f.samId,
      requesterUserId: h.f.samId,
      promptId: lease.promptId,
    });
    expect((await h.generations(lease.sessionId)).connector_generation).toBeNull();
    expect(await shown(await h.command(lease.sessionId, "prompt"))).toBeNull();
    expect(await shown(start, { version: 1, runtimes: [] })).toBeNull();
    expect(await shown(start, bridge, { ...h.ref, organizationId: h.f.orgB })).toBeNull();
    // Nobody has asked for anything yet: no one's tools are shown.
    await h.f.su.query("update app.work_prompts set status='completed' where work_session_id=$1", [
      lease.sessionId,
    ]);
    expect(await shown()).toBeNull();
  });
});
