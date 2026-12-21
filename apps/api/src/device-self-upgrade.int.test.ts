import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkSessionDraft } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Daemon, FakeRuntime } from "../../local-runtime/src/index";
import { type PairingReview, pairByDeviceCode } from "../../local-runtime/src/pair";
import {
  ACCOUNT_FILE_DIR,
  accountFileAuthority,
  registerAccountFileCustody,
} from "../../local-runtime/src/service/account-file-custody";
import { startTestStack, type TestClient, type TestStack } from "./testing";
import { eventually } from "./testing-device";
import { approveTestDevice } from "./testing-device-grant";
import { setupAdmin } from "./testing-dictation";
import {
  createTeamProject,
  invite,
  linkRepo,
  pairLegacyDevice,
  settled,
  shareDevice,
  workPromptIntent,
} from "./testing-workzone";

/** ADR-0110: zero-touch signed identity for service devices with account-file key custody. */

let stack: TestStack;
let su: pg.Client;
let owner: { client: TestClient; organizationId: string; userId: string };
let member: { client: TestClient; userId: string };
const logs: string[] = [];
const homes: string[] = [];

beforeAll(async () => {
  stack = await startTestStack({
    useListenerOrigin: true,
    env: { LOG_LEVEL: "warn" },
    logStream: { write: (line: string) => void logs.push(line) },
  });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  owner = await setupAdmin(stack, { name: "Server owner", email: "owner@self-upgrade.test" });
  member = await invite(stack, owner.client, "member@self-upgrade.test", "Teammate", "developer");
}, 180_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

function serviceHome(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  homes.push(root);
  const home = join(root, ".ocw");
  mkdirSync(home, { mode: 0o700 });
  chmodSync(home, 0o700);
  return { root, home };
}

async function deviceRow(deviceId: string) {
  const res = await su.query(
    "select identity_state, key_generation, token_hash, host_kind from app.devices where id = $1",
    [deviceId],
  );
  return res.rows[0] as {
    identity_state: string;
    key_generation: number;
    token_hash: string | null;
    host_kind: string | null;
  };
}

const quiet = (lines: string[]) => {
  const log = (level: string) => (msg: string, meta?: unknown) =>
    void lines.push(`${level} ${msg} ${meta ? JSON.stringify(meta) : ""}`);
  return { info: log("info"), warn: log("warn"), debug: log("debug"), error: log("error") };
};

describe("a v0.6.8 service device upgrades itself on start (ADR-0110)", () => {
  it("binds the same device on start, then a teammate's admitted session runs with 'Allow for this session'", async () => {
    const { deviceId, token } = await pairLegacyDevice(stack, owner.client, "Ubuntu server");
    const { root, home } = serviceHome("ocw-self-upgrade-");
    // Exactly what a v0.6.8 install leaves: its public settings and the token file. No manual step follows.
    writeFileSync(join(home, "device-token"), `${token}\n`, { mode: 0o600 });
    writeFileSync(join(home, "runtime.json"), `${JSON.stringify({ serverUrl: stack.baseUrl, deviceId })}\n`, {
      mode: 0o600,
    });
    // The CLI entry registers this on every ordinary invocation of a service host.
    expect(registerAccountFileCustody(home)).toBe(true);
    const lines: string[] = [];
    const dump = () => `${lines.join("\n")}\n--- api ---\n${logs.slice(-30).join("")}`;
    const daemon = await Daemon.create({
      home,
      env: { CODEX_HOME: join(root, "codex"), OCW_RUNTIME_HOST: "service" },
      config: { serverUrl: stack.baseUrl, deviceId },
      controlSocket: false,
      runtimes: [new FakeRuntime("claude-code", 20)],
      logger: quiet(lines),
      link: { backoffMinMs: 50, backoffMaxMs: 100 },
    });
    try {
      const tree = join(root, "repo");
      mkdirSync(tree);
      const local = await daemon.registry.add(tree);
      await daemon.start();
      await eventually(async () => (daemon.isConnected ? true : undefined), 15_000).catch(() => {
        throw new Error(`never connected\n${dump()}`);
      });

      // Bound, same device ID, the token hash cleared, its key in the account-file custody folder.
      const row = await deviceRow(deviceId);
      expect(row.identity_state).toBe("bound");
      expect(row.key_generation).toBeGreaterThanOrEqual(1);
      expect(row.token_hash).toBeNull();
      expect(existsSync(join(home, ACCOUNT_FILE_DIR))).toBe(true);
      const audit = await su.query(
        "select metadata from app.audit_events where action = 'device.identity_bound' and device_id = $1",
        [deviceId],
      );
      expect(audit.rows).toEqual([{ metadata: { intent: "upgrade", generation: 1, via: "legacy_token" } }]);
      // After the first signed reconnect, the runtime deletes the token it no longer needs.
      await eventually(async () => (existsSync(join(home, "device-token")) ? undefined : true), 15_000).catch(
        () => {
          throw new Error(`token file never retired\n${dump()}`);
        },
      );
      await eventually(async () => ((await deviceRow(deviceId)).host_kind === "service" ? true : undefined));

      // The project announced by the server, linked to a team project the teammate belongs to.
      const projectId = await eventually(async () => {
        const res = await owner.client.request("GET", "/api/v1/projects");
        const projects = res.body?.projects as Array<{ id: string; name: string }>;
        return projects.find((p) => p.name === local.name)?.id;
      }).catch(() => {
        throw new Error(`project never synced\n${dump()}`);
      });
      const { unitId } = await createTeamProject(stack, owner.client, {
        name: "Server team",
        members: [{ userId: member.userId }],
      });
      await linkRepo(stack, {
        organizationId: owner.organizationId,
        unitId,
        projectId,
        deviceId,
        linkedBy: owner.userId,
      });
      await shareDevice(owner.client, deviceId, member.userId);
      await settled(stack, owner.organizationId);

      // The teammate asks to start a session; the owner admits it through the existing flow.
      const launch = await member.client.request("POST", "/api/v1/work-sessions", {
        projectId,
        runtime: "claude-code",
        operationId: randomUUID(),
        title: "Teammate on the server",
        visibility: { kind: "project" },
      });
      expect(launch.status, JSON.stringify(launch.body)).toBe(202);
      const draft = WorkSessionDraft.parse(launch.body);
      const decided = await owner.client.request(
        "POST",
        `/api/v1/work-admissions/${draft.requestId}/decision`,
        { expectedRevision: draft.revision, decision: "accept" },
      );
      expect(decided.status, JSON.stringify(decided.body)).toBe(200);
      const id = draft.sessionId;
      const session = async () =>
        (await member.client.request("GET", `/api/v1/work-sessions/${id}`)).body as {
          session: { status: string; deviceOnline: boolean };
          prompts: Array<{ id: string; status: string }>;
          approvals: Array<{ id: string; status: string }>;
        };
      await eventually(
        async () => ((await session())?.session?.status === "idle" ? true : undefined),
        20_000,
      ).catch(async () => {
        throw new Error(`session never idle ${JSON.stringify(await session())}\n${dump()}`);
      });

      // The teammate's prompt asks for a tool; "Allow for this session" answers it at this key generation.
      const completed = (promptId: string) =>
        eventually(async () =>
          (await session()).prompts.find((p) => p.id === promptId)?.status === "completed" ? true : undefined,
        ).catch(async () => {
          throw new Error(`prompt never completed ${JSON.stringify(await session())}\n${dump()}`);
        });
      const first = await (await workPromptIntent(member.client, id, { body: "Write a file" })).send();
      expect(first.status, JSON.stringify(first.body)).toBe(200);
      const approvalId = await eventually(
        async () => (await session()).approvals.find((a) => a.status === "pending")?.id,
      ).catch(async () => {
        throw new Error(`approval never shown ${JSON.stringify(await session())}\n${dump()}`);
      });
      const answer = await member.client.request(
        "POST",
        `/api/v1/work-sessions/${id}/approvals/${approvalId}`,
        {
          decision: "session",
        },
      );
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      const stored = await su.query(
        `select a.decision, a.device_generation, (select count(*)::int from app.work_session_allowances g
           where g.approval_id = a.id) as allowances from app.work_approvals a where a.id = $1`,
        [approvalId],
      );
      expect(stored.rows).toEqual([{ decision: "session", device_generation: 1, allowances: 1 }]);
      await completed(first.body!.id as string);

      // The next turn runs to completion under the same allowance, without asking again.
      const second = await (await workPromptIntent(member.client, id, { body: "Write another file" })).send();
      expect(second.status, JSON.stringify(second.body)).toBe(200);
      await completed(second.body!.id as string);
      const all = await su.query(
        "select status, decision, decided_by from app.work_approvals where work_session_id = $1 order by created_at",
        [id],
      );
      expect(all.rows.map((r) => r.status)).toEqual(["approved", "approved"]);
      // The second request was answered by the stored allowance: no one was asked again.
      expect(all.rows.map(({ decision, decided_by }) => ({ decision, decided_by }))).toEqual([
        { decision: "session", decided_by: member.userId },
        { decision: "once", decided_by: member.userId },
      ]);
    } finally {
      await daemon.stop();
    }
  });

  it("pairs a new service device with one owner code and ends bound, not legacy", async () => {
    const { root, home } = serviceHome("ocw-fresh-service-");
    const authority = await accountFileAuthority({ home, origin: stack.baseUrl });
    const name = "Fresh Ubuntu server";
    let approval: Promise<unknown> | undefined;
    const printed: string[] = [];
    const paired = await pairByDeviceCode({
      home,
      serverUrl: stack.baseUrl,
      authority,
      name,
      onReview: ({ userCode }: PairingReview) => {
        // The owner enters the code; comparing the checksum is optional.
        approval = approveTestDevice(owner.client, userCode, name);
        void approval.catch(() => {});
      },
      out: (line: string) => void printed.push(line),
      warn() {},
      sleep: async (ms: number) => {
        await approval;
        await new Promise((resolve) => setTimeout(resolve, ms));
      },
    } as Parameters<typeof pairByDeviceCode>[0]);
    expect(paired.deviceKeyRef).toBe(authority.context.reference);
    expect(printed.some((line) => line.includes("optional"))).toBe(true);
    const row = await deviceRow(paired.deviceId);
    expect(row.identity_state).toBe("bound");
    expect(row.key_generation).toBe(1);
    expect(row.token_hash).toBeNull();
    expect(existsSync(join(home, "device-token"))).toBe(false);
    const lines: string[] = [];
    const daemon = await Daemon.create({
      home,
      env: { CODEX_HOME: join(root, "codex"), OCW_RUNTIME_HOST: "service" },
      authority,
      config: { serverUrl: stack.baseUrl },
      controlSocket: false,
      runtimes: [new FakeRuntime("claude-code")],
      logger: quiet(lines),
      link: { backoffMinMs: 50, backoffMaxMs: 100 },
    });
    try {
      await daemon.start();
      await eventually(async () => (daemon.isConnected ? true : undefined), 15_000).catch(() => {
        throw new Error(`never connected\n${lines.join("\n")}`);
      });
    } finally {
      await daemon.stop();
    }
  });
});
