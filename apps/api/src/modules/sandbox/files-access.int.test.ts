import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { codeOf, type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";

/**
 * ADR-0155 (meeting of 2026-12-28, point 8): what a person reads when they open their agent's files. A start that
 * failed once is history, not the state of the service: the page says what is true now, and trying again works. A
 * switched-off sandbox says who switched it off.
 */

let s: SandboxStack;

const status = (who: TestClient, id: string) =>
  who.request("GET", `/api/v1/agents/${id}/sandbox`) as Promise<Res>;
const list = (who: TestClient, id: string) =>
  who.request("GET", `/api/v1/agents/${id}/sandbox/files?path=`) as Promise<Res>;
const restart = (who: TestClient, id: string) =>
  who.request("POST", `/api/v1/agents/${id}/sandbox/restart`) as Promise<Res>;
const switchSandbox = (who: TestClient, id: string, sandbox: boolean) =>
  ok(who.request("PATCH", `/api/v1/agents/${id}/capabilities`, { sandbox }) as Promise<Res>);
const storedState = async (id: string) =>
  (await s.su.query("select state from app.bot_sandboxes where agent_id = $1 and kind = 'sbx'", [id])).rows[0]
    ?.state as string | undefined;

beforeAll(async () => {
  s = await startSandboxStack();
  await s.setPolicy({ enabled: true });
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("a start that failed does not stay on the page", () => {
  it("while the service is down the status says so; once it answers, the sandbox reads as stopped and lists", async () => {
    const bot = await s.newBot("Recovers");
    const ev = await s.turnOf(s.sam, bot.dm, bot.id);
    s.sandboxd.fake.setDown(true);
    try {
      const r = await s.cell("/sandbox/exec", { eventId: ev.eventId, agentId: bot.id, argv: ["true"] });
      expect(r.status).toBe(503);
      expect(await ok(status(s.victor, bot.id))).toMatchObject({
        state: "unavailable",
        stopReason: "service_down",
      });
    } finally {
      s.sandboxd.fake.setDown(false);
    }
    // The stored row still remembers the failure: that is what the page showed for good.
    expect(await storedState(bot.id)).toBe("unavailable");
    expect(await ok(status(s.victor, bot.id))).toMatchObject({ state: "stopped", stopReason: null });
    expect(await ok(list(s.victor, bot.id))).toEqual({ path: "", entries: [], more: 0 });
  });

  it("starting it from the page creates a sandbox whose first start never finished", async () => {
    const bot = await s.newBot("Never created");
    await s.su.query(
      `insert into app.bot_sandboxes (organization_id, agent_id, kind, state, stop_reason)
       values ($1, $2, 'sbx', 'unavailable', 'service_down')`,
      [s.orgA, bot.id],
    );
    expect(await ok(restart(s.victor, bot.id))).toMatchObject({ state: "running", stopReason: null });
    expect(s.sandboxd.fake.stateOf({ orgId: s.orgA, agentId: bot.id })).toBe("running");
  });

  it("a start nobody finished (the API restarted) stops reading as starting after five minutes", async () => {
    const bot = await s.newBot("Orphan");
    await s.su.query(
      `insert into app.bot_sandboxes (organization_id, agent_id, kind, state, updated_at)
       values ($1, $2, 'sbx', 'starting', now() - interval '1 minute')`,
      [s.orgA, bot.id],
    );
    expect((await ok(status(s.victor, bot.id))).state).toBe("starting");
    await s.su.query(
      "update app.bot_sandboxes set updated_at = now() - interval '6 minutes' where agent_id = $1",
      [bot.id],
    );
    expect(await ok(status(s.victor, bot.id))).toMatchObject({ state: "stopped", stopReason: null });
  });
});

describe("a switched-off sandbox says who switched it off", () => {
  let mine: string;
  beforeAll(async () => {
    mine = ((await ok(s.sam.request("POST", "/api/v1/agents/personal", {}) as Promise<Res>)) as Json).agent
      .id;
  });

  it("the agent's own switch: the owner may turn it on, and then nothing is blocked", async () => {
    await switchSandbox(s.sam, mine, false);
    expect(await ok(status(s.sam, mine))).toMatchObject({ blocked: "bot_off" });
    const r = await restart(s.sam, mine);
    expect([r.status, codeOf(r)]).toEqual([403, "bot_off"]);
    await switchSandbox(s.sam, mine, true);
    expect(await ok(status(s.sam, mine))).toMatchObject({ blocked: null });
  });

  it("the organization's switch and the kill switch come first; only an admin gets the settings", async () => {
    await switchSandbox(s.sam, mine, false);
    await s.setPolicy({ enabled: false });
    try {
      expect(await ok(status(s.sam, mine))).toMatchObject({
        blocked: "org_off",
        viewerCan: { files: true, control: true, settings: false },
      });
      const team = await s.newBot("Team");
      expect(await ok(status(s.victor, team.id))).toMatchObject({
        blocked: "org_off",
        viewerCan: { settings: true },
      });
      // Turning it off keeps the files: they still list.
      expect((await list(s.sam, mine)).status).toBe(200);
    } finally {
      await s.setPolicy({ enabled: true });
    }
    await s.setPolicy({ killed: true });
    try {
      expect((await ok(status(s.sam, mine))).blocked).toBe("killed");
    } finally {
      await s.setPolicy({ killed: false });
      await switchSandbox(s.sam, mine, true);
    }
  });

  it("a stranger learns nothing", async () => {
    for (const who of [s.alex, s.victor, s.eve]) expect((await status(who, mine)).status).toBe(404);
  });
});
