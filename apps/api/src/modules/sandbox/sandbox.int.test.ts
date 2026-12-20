import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sha256Hex } from "../../lib/crypto";
import { type TestClient, WEB_ORIGIN } from "../../testing";
import { codeOf, type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { invite } from "../../testing-workzone";

/**
 * 07.8-05 Task 3 (SBX-02; D-09; P-04, P-17): the admins' kill switch. `POST /api/v1/sandbox/kill` records who and when,
 * marks every sandbox of the organization killed, audits `sandbox.killed`, asks sandboxd to stop the organization after
 * the commit, and refuses every later exec (`killed`) and every offering until `POST /api/v1/sandbox/resume`. Only
 * `bot.manage` at the organization may do it; another organization's admin reaches only their own. The `/sandbox`
 * routes registered in the app equal the routes this file covers with organization-B cases.
 */

const EXEC = "ocw_sandbox_exec";

let s: SandboxStack;
let marta: TestClient;

const kill = (who: TestClient) => who.request("POST", "/api/v1/sandbox/kill") as Promise<Res>;
const resume = (who: TestClient) => who.request("POST", "/api/v1/sandbox/resume") as Promise<Res>;
const exec = (ev: Json, argv: string[], token?: string): Promise<Res> =>
  s.cell("/sandbox/exec", { eventId: ev.eventId, agentId: s.scoutId, argv }, token);
const calls = (op: string, orgId?: string) =>
  (orgId ? s.sandboxd.stats().orgs[orgId]?.[op] : s.sandboxd.stats().calls[op]) ?? 0;

const policyOf = async (orgId: string) =>
  (
    await s.su.query("select killed_at, killed_by from app.sandbox_policies where organization_id = $1", [
      orgId,
    ])
  ).rows[0] as Json | undefined;

/** 07.8-11: the settings row as stored (organization-B cases of the settings routes). */
const settingsRowOf = async (orgId: string) =>
  (
    await s.su.query(
      "select enabled, egress_allow_hosts, version, killed_at from app.sandbox_policies where organization_id = $1",
      [orgId],
    )
  ).rows[0] as Json | undefined;

const audits = async (orgId: string, action: string) =>
  (
    await s.su.query(
      "select actor_kind, actor_id, user_id, metadata from app.audit_events where organization_id = $1 and action = $2 order by occurred_at",
      [orgId, action],
    )
  ).rows as Json[];

beforeAll(async () => {
  s = await startSandboxStack();
  await s.setPolicy({ enabled: true });
  ({ client: marta } = await invite(s.stack, s.victor, "marta@example.test", "Marta Gil", "lead"));
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("the kill switch stops every sandbox of the organization until resumed (D-09)", () => {
  it("kill: who and when, every sandbox killed, audited once, sandboxd told after the commit, exec refused", async () => {
    const ev = await s.turnOf(s.sam, s.samDm);
    expect((await exec(ev, ["true"])).status).toBe(200);
    const killOrgBefore = calls("killOrg", s.orgA);

    const settings = await ok(kill(s.victor));
    expect(settings.killed).toMatchObject({ by: { id: s.victorId, displayName: "Víctor Ruiz" } });
    expect(typeof settings.killed.at).toBe("string");
    const row = await policyOf(s.orgA);
    expect(row?.killed_at).not.toBeNull();
    expect(row?.killed_by).toBe(s.victorId);
    const killed = await audits(s.orgA, "sandbox.killed");
    expect(killed).toHaveLength(1);
    expect(killed[0]).toMatchObject({ actor_kind: "user", actor_id: s.victorId, user_id: s.victorId });
    expect(killed[0]?.metadata).toEqual({ sandboxes: 1, browsers: 0 });
    expect(calls("killOrg", s.orgA)).toBe(killOrgBefore + 1);
    expect(s.sandboxd.fake.stateOf({ orgId: s.orgA, agentId: s.scoutId })).toBe("killed");
    const boxes = (
      await s.su.query("select state, stop_reason from app.bot_sandboxes where organization_id = $1", [
        s.orgA,
      ])
    ).rows;
    expect(boxes).toEqual([{ state: "killed", stop_reason: "kill_switch" }]);

    // The turn delivered before the kill: refused before sandboxd.
    const execBefore = calls("exec");
    const r = await exec(ev, ["echo", "hi"]);
    expect(r.status).toBe(403);
    expect(codeOf(r)).toBe("killed");
    expect(calls("exec")).toBe(execBefore);
    // The next delivered turn offers no sandbox tool.
    const next = await s.turnOf(s.sam, s.samDm);
    expect((next.turn.tools as string[]).filter((t) => t.startsWith("ocw_sandbox_"))).toEqual([]);
  });

  it("kill twice is idempotent: one audit row per state change", async () => {
    const at = (await policyOf(s.orgA))?.killed_at;
    await ok(kill(s.victor));
    expect((await policyOf(s.orgA))?.killed_at).toEqual(at);
    expect(await audits(s.orgA, "sandbox.killed")).toHaveLength(1);
  });

  it("resume: the kill state cleared and audited; the next exec runs again (ensure asked again)", async () => {
    const settings = await ok(resume(s.victor));
    expect(settings.killed).toBeNull();
    expect(await policyOf(s.orgA)).toEqual({ killed_at: null, killed_by: null });
    expect(await audits(s.orgA, "sandbox.resumed")).toHaveLength(1);
    await ok(resume(s.victor));
    expect(await audits(s.orgA, "sandbox.resumed")).toHaveLength(1);

    const ensureBefore = calls("ensure");
    const ev = await s.turnOf(s.sam, s.samDm);
    expect(ev.turn.tools).toContain(EXEC);
    const r = await exec(ev, ["echo", "back"]);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body?.stdout).toBe("back\n");
    expect(calls("ensure")).toBe(ensureBefore + 1);
  });

  it("a member without bot.manage and a lead get 403; nothing changes", async () => {
    for (const who of [s.sam, marta]) {
      const k = await kill(who);
      expect(k.status).toBe(403);
      expect((await resume(who)).status).toBe(403);
    }
    expect((await policyOf(s.orgA))?.killed_at).toBeNull();
    expect(await audits(s.orgA, "sandbox.killed")).toHaveLength(1);
  });

  it("organization B's admin kills and resumes organization B only", async () => {
    const aBefore = s.sandboxd.stats().orgs[s.orgA] ?? {};
    await ok(kill(s.eve));
    expect((await policyOf(s.orgB))?.killed_at).not.toBeNull();
    expect((await policyOf(s.orgA))?.killed_at).toBeNull();
    expect(await audits(s.orgB, "sandbox.killed")).toHaveLength(1);
    expect(await audits(s.orgA, "sandbox.killed")).toHaveLength(1);
    expect(calls("killOrg", s.orgB)).toBe(1);
    expect(s.sandboxd.stats().orgs[s.orgA] ?? {}).toEqual(aBefore);
    // Organization A's bots still run.
    const ev = await s.turnOf(s.sam, s.samDm);
    expect((await exec(ev, ["true"])).status).toBe(200);
    await ok(resume(s.eve));
    expect((await policyOf(s.orgB))?.killed_at).toBeNull();
  });

  it("sandboxd down during a kill: the organization stays killed (fail closed) and the next kill retries", async () => {
    s.sandboxd.fake.setDown(true);
    try {
      await ok(kill(s.victor));
    } finally {
      s.sandboxd.fake.setDown(false);
    }
    expect((await policyOf(s.orgA))?.killed_at).not.toBeNull();
    const ev = await s.turnOf(s.sam, s.samDm);
    expect((ev.turn.tools as string[]).includes(EXEC)).toBe(false);
    const before = calls("killOrg", s.orgA);
    await ok(kill(s.victor));
    expect(calls("killOrg", s.orgA)).toBe(before + 1);
    await ok(resume(s.victor));
  });
});

describe("cross-tenant guards derived from the authz registry (P-17, 07.4 #169)", () => {
  it("every registered /sandbox route is covered by an organization-B case", async () => {
    const tokenB = `ocw_cell_${randomUUID()}${randomUUID()}`;
    await s.su.query(
      "insert into app.agent_credentials (organization_id, kind, token_hash) values ($1, 'channel_plugin', $2)",
      [s.orgB, sha256Hex(tokenB)],
    );
    const ev = await s.turnOf(s.sam, s.samDm);
    const execBefore = calls("exec");
    const turns = `/api/v1/agents/${s.scoutId}/sandbox/turns`;
    const turn = `${turns}/${ev.eventId}`;
    const snapshotCalls = () =>
      ["snapTurns", "snapChanges", "snapRead", "snapRestore"].map((op) => calls(op));
    const beforeSnapshots = snapshotCalls();
    const cases: Record<string, () => Promise<void>> = {
      "GET /api/v1/agents/:id/sandbox/turns": async () => {
        expect((await s.eve.request("GET", turns)).status).toBe(404);
      },
      "GET /api/v1/agents/:id/sandbox/turns/:eventId": async () => {
        expect((await s.eve.request("GET", turn)).status).toBe(404);
      },
      "GET /api/v1/agents/:id/sandbox/turns/:eventId/file": async () => {
        expect((await s.eve.request("GET", `${turn}/file?path=notes.txt`)).status).toBe(404);
      },
      "POST /api/v1/agents/:id/sandbox/turns/:eventId/restore": async () => {
        const denied = await s.eve.request("POST", `${turn}/restore`, {
          paths: ["notes.txt"],
          ifSha: { "notes.txt": sha256Hex("before") },
        });
        expect(denied.status).toBe(404);
      },
      "POST /api/v1/sandbox/kill": async () => {
        await ok(kill(s.eve));
        expect((await policyOf(s.orgA))?.killed_at).toBeNull();
        await ok(resume(s.eve));
      },
      "POST /api/v1/sandbox/resume": async () => {
        await ok(kill(s.victor));
        await ok(resume(s.eve));
        expect((await policyOf(s.orgA))?.killed_at).not.toBeNull();
        await ok(resume(s.victor));
      },
      // 07.8-11: people's file routes; organization B's admin with organization A's bot id is a 404.
      "GET /api/v1/agents/:id/sandbox/files": async () => {
        const r = (await s.eve.request("GET", `/api/v1/agents/${s.scoutId}/sandbox/files?path=`)) as Res;
        expect(r.status).toBe(404);
      },
      "GET /api/v1/agents/:id/sandbox/files/download": async () => {
        const r = (await s.eve.request(
          "GET",
          `/api/v1/agents/${s.scoutId}/sandbox/files/download?path=notes.txt`,
        )) as Res;
        expect(r.status).toBe(404);
      },
      "GET /api/v1/agents/:id/sandbox/files/content": async () => {
        const r = (await s.eve.request(
          "GET",
          `/api/v1/agents/${s.scoutId}/sandbox/files/content?path=notes.txt`,
        )) as Res;
        expect(r.status).toBe(404);
      },
      "POST /api/v1/agents/:id/sandbox/files/upload": async () => {
        const res = await fetch(
          `${s.stack.baseUrl}/api/v1/agents/${s.scoutId}/sandbox/files/upload?path=&name=x.txt`,
          {
            method: "POST",
            headers: {
              origin: WEB_ORIGIN,
              cookie: s.eve.cookieHeader,
              "content-type": "application/octet-stream",
            },
            body: Buffer.from("x"),
          },
        );
        expect(res.status).toBe(404);
      },
      "DELETE /api/v1/agents/:id/sandbox/files": async () => {
        const r = (await s.eve.request(
          "DELETE",
          `/api/v1/agents/${s.scoutId}/sandbox/files?path=notes.txt`,
        )) as Res;
        expect(r.status).toBe(404);
      },
      // 07.25-15: the people's text write and move.
      "PUT /api/v1/agents/:id/sandbox/files/content": async () => {
        const r = (await s.eve.request("PUT", `/api/v1/agents/${s.scoutId}/sandbox/files/content`, {
          path: "notes.txt",
          content: "from B",
          expectedVersion: "a".repeat(64),
        })) as Res;
        expect(r.status).toBe(404);
      },
      "POST /api/v1/agents/:id/sandbox/files/move": async () => {
        const r = (await s.eve.request("POST", `/api/v1/agents/${s.scoutId}/sandbox/files/move`, {
          from: "notes.txt",
          to: "moved.txt",
        })) as Res;
        expect(r.status).toBe(404);
      },
      "GET /api/v1/agents/:id/sandbox": async () => {
        expect(((await s.eve.request("GET", `/api/v1/agents/${s.scoutId}/sandbox`)) as Res).status).toBe(404);
      },
      "POST /api/v1/agents/:id/sandbox/stop": async () => {
        const r = (await s.eve.request("POST", `/api/v1/agents/${s.scoutId}/sandbox/stop`)) as Res;
        expect(r.status).toBe(404);
      },
      "POST /api/v1/agents/:id/sandbox/restart": async () => {
        const r = (await s.eve.request("POST", `/api/v1/agents/${s.scoutId}/sandbox/restart`)) as Res;
        expect(r.status).toBe(404);
      },
      "GET /api/v1/sandbox/settings": async () => {
        const b = (await ok(s.eve.request("GET", "/api/v1/sandbox/settings") as Promise<Res>)) as Json;
        expect(b.settings.enabled).toBe(false);
        expect((await settingsRowOf(s.orgA))?.enabled).toBe(true);
      },
      "PUT /api/v1/sandbox/settings": async () => {
        const before = await settingsRowOf(s.orgA);
        const b = (await ok(s.eve.request("GET", "/api/v1/sandbox/settings") as Promise<Res>)) as Json;
        await ok(
          s.eve.request("PUT", "/api/v1/sandbox/settings", {
            expectedVersion: b.settings.version,
            allowHosts: ["evil.example.com"],
          }) as Promise<Res>,
        );
        expect(await settingsRowOf(s.orgA)).toEqual(before);
      },
      "POST /agent-channel/v1/sandbox/exec": async () => {
        const r = await exec(ev, ["echo", "hi"], tokenB);
        expect(r.status).toBe(403);
        expect(codeOf(r)).toBe("no_trigger");
      },
    };
    // The bots' file and process tools (07.8-10) have their own registry-derived cases in
    // agent-channel/sandbox-tools.int.test.ts (import since 07.8-25), the sandbox packages (07.8-18) in
    // sandbox/packages.int.test.ts.
    const toolRoutes = /^POST \/agent-channel\/v1\/sandbox\/(process|read|write|list|delete|share|import)$/u;
    const registered = [...s.stack.built.authz.routes.keys()].filter(
      (k) => k.includes("/sandbox") && !toolRoutes.test(k) && !k.includes("/sandbox/packages"),
    );
    expect(registered.sort()).toEqual(Object.keys(cases).sort());
    for (const [key, run] of Object.entries(cases)) {
      expect(s.stack.built.authz.routes.get(key), key).toBe(
        key.includes("/agent-channel/") ? "cell" : "user",
      );
      await run();
    }
    expect(snapshotCalls()).toEqual(beforeSnapshots);
    expect(calls("exec")).toBe(execBefore);
    const rows = (
      await s.su.query("select count(*)::int as n from app.agent_tool_calls where event_id = $1", [
        ev.eventId,
      ])
    ).rows[0];
    expect(rows.n).toBe(0);
  });
});
