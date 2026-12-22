import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Daemon, FakeRuntime } from "../../local-runtime/src/index";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "./testing";
import { eventually } from "./testing-device";
import { pairLegacyDevice, workPromptIntent } from "./testing-workzone";

/** A session created on 0.6.8 has no recorded checkout, so 0.7 can never resume its provider thread. */

const ADMIN = { name: "Víctor Ruiz", email: "victor@example.test", password: "correct-horse-battery" };

describe("a 0.6.8 session on a 0.7 workspace", () => {
  let stack: TestStack;
  let su: pg.Client;
  let admin: TestClient;
  const logs: string[] = [];

  beforeAll(async () => {
    stack = await startTestStack({
      env: { LOG_LEVEL: "warn" },
      logStream: { write: (line: string) => void logs.push(line) },
    });
    su = new pg.Client({ connectionString: stack.db.superuserUrl });
    await su.connect();
    admin = new TestClient(stack.baseUrl);
    const setup = await admin.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      ...ADMIN,
      orgName: "Autofy Labs",
    });
    expect(setup.status, JSON.stringify(setup.body)).toBe(200);
  });
  afterAll(async () => {
    await su?.end();
    await stack?.stop();
  });

  it("comes back on a fresh thread when its device reconnects, with its history", async () => {
    const { deviceId, token } = await pairLegacyDevice(stack, admin, "Legacy server");
    const home = mkdtempSync(join(tmpdir(), "ocw-legacy-reopen-"));
    chmodSync(home, 0o700);
    writeFileSync(join(home, "device-token"), `${token}\n`, { mode: 0o600 });
    const lines: string[] = [];
    const log = (level: string) => (msg: string, meta?: unknown) =>
      void lines.push(`${level} ${msg} ${meta ? JSON.stringify(meta) : ""}`);
    const make = () =>
      Daemon.create({
        home,
        env: { CODEX_HOME: join(home, "codex"), OCW_RUNTIME_HOST: "service" },
        config: { serverUrl: stack.baseUrl, deviceId },
        controlSocket: false,
        runtimes: [new FakeRuntime("claude-code", 20)],
        logger: { info: log("info"), warn: log("warn"), debug: log("debug"), error: log("error") },
        link: { backoffMinMs: 50, backoffMaxMs: 100 },
      });
    const dump = () => `${lines.join("\n")}\n--- api ---\n${logs.slice(-30).join("")}`;
    const session = async (id: string) =>
      (await admin.request("GET", `/api/v1/work-sessions/${id}`)).body as {
        session: { status: string; deviceOnline: boolean };
        prompts: Array<{ id: string; status: string }>;
      };
    const completes = async (id: string, promptId: string) =>
      eventually(async () =>
        (await session(id)).prompts.find((p) => p.id === promptId)?.status === "completed" ? true : undefined,
      ).catch(async () => {
        throw new Error(`prompt never completed ${JSON.stringify(await session(id))}\n${dump()}`);
      });

    let daemon = await make();
    try {
      mkdirSync(join(home, "repo"));
      const local = await daemon.registry.add(join(home, "repo"));
      await daemon.start();
      const projectId = await eventually(async () => {
        const res = await admin.request("GET", "/api/v1/projects");
        const projects = (res.body?.projects ?? []) as Array<{ id: string; name: string }>;
        return projects.find((p) => p.name === local.name)?.id;
      });
      const started = await admin.request("POST", "/api/v1/work-sessions", {
        projectId,
        permissionMode: "acceptEdits",
      });
      expect(started.status, JSON.stringify(started.body)).toBe(200);
      const id = started.body!.id as string;
      await eventually(async () => ((await session(id)).session.status === "idle" ? true : undefined));
      const first = await (await workPromptIntent(admin, id, { body: "First turn" })).send();
      expect(first.status, JSON.stringify(first.body)).toBe(200);
      await completes(id, first.body!.id as string);
      const { rows: before } = await su.query(
        "select runtime_session_id from app.work_sessions where id = $1",
        [id],
      );
      expect(before[0]?.runtime_session_id).toBeTruthy();

      // The upgrade: the daemon goes away, and the rows look like 0.6.8's (no recorded checkout, a start that names
      // no checkout project).
      await daemon.stop();
      await eventually(
        async () => ((await session(id)).session.deviceOnline === false ? true : undefined),
        20_000,
      );
      // The column is immutable for 0.7 rows; replica mode skips that trigger to fake an older row.
      await su.query("begin");
      await su.query("set local session_replication_role = replica");
      await su.query("update app.work_sessions set checkout_admission = null where id = $1", [id]);
      await su.query(
        `update app.device_commands set payload = payload - 'checkoutProjectId'
          where work_session_id = $1 and kind = 'session.start'`,
        [id],
      );
      await su.query("commit");
      daemon = await make();
      await daemon.start();
      // It comes back by itself on a fresh thread instead of staying parked in "Host offline".
      await eventually(async () => {
        const s = (await session(id)).session;
        return s.deviceOnline && s.status === "idle" ? true : undefined;
      }).catch(async () => {
        throw new Error(`session stayed parked ${JSON.stringify((await session(id)).session)}\n${dump()}`);
      });
      const next = await (await workPromptIntent(admin, id, { body: "After the upgrade" })).send();
      expect(next.status, JSON.stringify(next.body)).toBe(200);
      await completes(id, next.body!.id as string);
      const detail = await session(id);
      expect(detail.prompts.map((p) => p.status)).toEqual(["completed", "completed"]);
      const { rows: starts } = await su.query(
        `select payload->>'resumeRuntimeSessionId' as resume from app.device_commands
          where work_session_id = $1 and kind = 'session.start' order by created_at desc limit 1`,
        [id],
      );
      expect(starts[0]?.resume ?? null).toBeNull();
    } finally {
      await daemon.stop();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
