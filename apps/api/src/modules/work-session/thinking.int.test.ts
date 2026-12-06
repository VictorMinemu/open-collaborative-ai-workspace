import { randomUUID } from "node:crypto";
import { workSessions } from "@ocw/db";
import { eq } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { eventually, type FakeDevice, type Frame, sleep } from "../../testing-device";
import { connectWithProject, pairDevice, startSession } from "../../testing-workzone";
import { createPermissionService } from "../organization";
import { readBotWorkSession } from "./bot-read";

/**
 * A runtime's thoughts in the Work Zone timeline (Phase 07.13.1.1.6, D-03, D-09; ADR-0053), on a real ephemeral
 * PostgreSQL: a device's `assistant.thinking` is stored once on `ws:<id>` and replayed in seq order by the detail route
 * to every viewer; a frame for a session of another device stores nothing; a bot's read of its session never carries a
 * thought (only `assistant.message` texts).
 */

const ADMIN = { name: "Víctor Ruiz", email: "victor@example.test", password: "correct-horse-battery" };

let stack: TestStack;
let su: pg.Client;
let admin: TestClient;
let adminId: string;
let orgId: string;
let mac: FakeDevice;
let macProject: string;
/** A second paired device of the same organization: owns none of the Mac's sessions. */
let other: FakeDevice;

type Cmd = Frame & { id: string; payload: Record<string, unknown>; sessionId: string };
type Json = Record<string, unknown>;

async function prompt(as: TestClient, sessionId: string, body: string): Promise<string> {
  const res = await as.request("POST", `/api/v1/work-sessions/${sessionId}/prompts`, { body });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body!.id as string;
}

async function promptStatus(id: string): Promise<string> {
  return (await su.query("select status from app.work_prompts where id = $1", [id])).rows[0].status;
}

const promptIs = (id: string, status: string) => eventually(async () => (await promptStatus(id)) === status);

/** The stored events of `ws:<sessionId>` of `type`, in seq order. */
async function storedEvents(sessionId: string, type: string) {
  const r = await su.query(
    `select seq, payload from app.stream_events where stream_id = $1 and type = 'work_session.event'
        and payload->'event'->>'type' = $2 order by seq`,
    [`ws:${sessionId}`, type],
  );
  return r.rows.map((row) => ({ seq: Number(row.seq), event: (row.payload as { event: Json }).event }));
}

/** A session on the Mac whose first prompt `p1` runs (dispatched, acked and started on the device). */
async function running(title: string) {
  const s = await startSession(admin, mac, macProject, { title });
  const p1 = await prompt(admin, s, "Update the README");
  const cmd = (await mac.command("prompt", s)) as Cmd;
  mac.ack(cmd.id);
  mac.event(s, { type: "prompt.started", promptId: p1 });
  await promptIs(p1, "running");
  return { s, p1 };
}

beforeAll(async () => {
  stack = await startTestStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  admin = new TestClient(stack.baseUrl);
  const setup = await admin.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    ...ADMIN,
    orgName: "Autofy Labs",
  });
  expect(setup.status).toBe(200);
  orgId = (setup.body!.organization as { id: string }).id;
  adminId = (setup.body!.user as { id: string }).id;
  const pairedMac = await pairDevice(stack, admin, "Víctor's MacBook");
  ({ device: mac, projectId: macProject } = await connectWithProject(stack, admin, pairedMac.token, {
    localId: "lp_mac",
    name: "ocw",
  }));
  const pairedOther = await pairDevice(stack, admin, "Build box");
  ({ device: other } = await connectWithProject(stack, admin, pairedOther.token, {
    localId: "lp_other",
    name: "other",
  }));
}, 180_000);

afterAll(async () => {
  await mac?.close().catch(() => {});
  await other?.close().catch(() => {});
  await su?.end();
  await stack?.stop();
});

describe("a thought goes from a device to the stream and back to every viewer (D-03)", () => {
  it("is stored once on ws:<id> and replayed in seq order between the tool and the answer", async () => {
    const { s, p1 } = await running("Thinking tracer");
    const toolUseId = randomUUID();
    const thought = { type: "assistant.thinking", promptId: p1, text: "Read the README before changing it" };
    const answer = {
      type: "assistant.message",
      messageId: randomUUID(),
      text: "The README now lists the apps.",
    };
    mac.event(s, { type: "tool.started", toolUseId, name: "Read", summary: "README.md" });
    mac.event(s, { type: "tool.completed", toolUseId, ok: true, summary: "README.md" });
    mac.event(s, thought);
    mac.event(s, { type: "assistant.thinking", promptId: p1, text: "" });
    mac.event(s, answer);
    await eventually(async () => (await storedEvents(s, "assistant.message")).length === 1);

    const stored = await storedEvents(s, "assistant.thinking");
    expect(stored.map((r) => r.event)).toEqual([thought, { ...thought, text: "" }]);

    const res = await admin.request("GET", `/api/v1/work-sessions/${s}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const events = res.body!.events as Array<{ seq: number; event: Json }>;
    const seqs = events.map((e) => e.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    const types = events.map((e) => e.event.type);
    const tool = types.indexOf("tool.started");
    const first = types.indexOf("assistant.thinking");
    const message = types.indexOf("assistant.message");
    expect(tool).toBeGreaterThanOrEqual(0);
    expect(first).toBeGreaterThan(tool);
    expect(message).toBeGreaterThan(first);
    expect(events.filter((e) => e.event.type === "assistant.thinking").map((e) => e.event)).toEqual([
      thought,
      { ...thought, text: "" },
    ]);
    expect(events.find((e) => e.event.type === "assistant.thinking")!.seq).toBe(stored[0]!.seq);
  });

  it("review IN-05: keeps the device's promptId only for an in-flight prompt of this session, else 'unknown'", async () => {
    const { s, p1 } = await running("Thought prompt id");
    const { s: elsewhere, p1: foreign } = await running("Another session");
    mac.event(s, { type: "assistant.thinking", promptId: p1, text: "own" });
    mac.event(s, { type: "assistant.thinking", promptId: foreign, text: "foreign" });
    mac.event(s, { type: "assistant.thinking", promptId: "not-a-uuid", text: "odd" });
    await eventually(async () => (await storedEvents(s, "assistant.thinking")).length === 3);
    expect((await storedEvents(s, "assistant.thinking")).map((r) => r.event)).toEqual([
      { type: "assistant.thinking", promptId: p1, text: "own" },
      { type: "assistant.thinking", promptId: "unknown", text: "foreign" },
      { type: "assistant.thinking", promptId: "unknown", text: "odd" },
    ]);
    expect(await storedEvents(elsewhere, "assistant.thinking")).toEqual([]);
  });

  it("stores nothing when another device sends a thought for the Mac's session", async () => {
    const { s, p1 } = await running("Not your session");
    other.event(s, { type: "assistant.thinking", promptId: p1, text: "Pretending to be the Mac" });
    await sleep(300);
    expect(await storedEvents(s, "assistant.thinking")).toEqual([]);
    // The Mac's own thought still lands: the drop is the other device's frame, not the session.
    mac.event(s, { type: "assistant.thinking", promptId: p1, text: "Mine" });
    await eventually(async () => (await storedEvents(s, "assistant.thinking")).length === 1);
    expect((await storedEvents(s, "assistant.thinking"))[0]!.event).toMatchObject({ text: "Mine" });
  });

  it("is never read by a bot: the session's bot read carries the answer, never the thought", async () => {
    const { s, p1 } = await running("Bot read");
    mac.event(s, { type: "assistant.thinking", promptId: p1, text: "secret plan of the model" });
    mac.event(s, { type: "assistant.message", messageId: randomUUID(), text: "Done: README updated." });
    await eventually(async () => (await storedEvents(s, "assistant.message")).length === 1);
    expect(await storedEvents(s, "assistant.thinking")).toHaveLength(1);

    const core = stack.built.core;
    const perms = createPermissionService(core);
    const read = await core.db.withTenant({ organizationId: orgId, userId: adminId }, async (tx) => {
      const [row] = await tx.select().from(workSessions).where(eq(workSessions.id, s));
      return readBotWorkSession(
        tx,
        { core, perms },
        { session: row!, sponsorUserId: adminId, agentId: randomUUID() },
      );
    });
    expect(read.output.texts.map((t) => t.text)).toEqual(["Done: README updated."]);
    expect(JSON.stringify(read)).not.toContain("secret plan of the model");
  });
});
