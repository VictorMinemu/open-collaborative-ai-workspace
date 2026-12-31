import {
  BACKGROUND_ENDED_MESSAGE,
  MESSAGE_SKIPPED_MESSAGE,
  MODEL_PROXY_TOKEN_TTL_SECONDS,
  STOP_UNPROVEN_MESSAGE,
} from "@ocw/contracts";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { eventually, sentAgain } from "../../testing-device";
import { moveToNewOrganization } from "../../testing-dictation";
import { ok } from "../../testing-sandbox";
import { attachUsageDevice, startUsageWorkspace } from "../../testing-usage";
import { grantSessionActions } from "../../testing-work-session-core";
import { createTokenService } from "../identity/jwt";

/**
 * ADR-0178 on a real PostgreSQL + Redis, the full API and the in-process fake provider: a running Work Zone turn is never
 * cut by something that takes no right away, and one that is cut goes on by itself in the same conversation.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;
type Command = { id: string; payload: Json };

/** Token-shaped values joined at runtime, so no credential-shaped literal sits whole in the repository. */
const setupToken = (fill: string) => ["sk", "ant", "oat01", fill.repeat(48)].join("-");
const TA = setupToken("A");
const TB = setupToken("B");

let w: Awaited<ReturnType<typeof startUsageWorkspace>>;
let admin: TestClient;

beforeAll(async () => {
  w = await startUsageWorkspace(true);
  admin = w.admin;
  await grantSessionActions(admin, w.userId, ["work_session.queue"]);
}, 180_000);
afterAll(async () => {
  await w?.stop();
});
beforeEach(async () => {
  await w.stack.upstream.reset();
  await w.su.query("update app.account_pool_accounts set removed_at = now() where removed_at is null");
});

const addToken = async (label: string, token: string) =>
  (await ok(admin.request("POST", "/api/v1/account-pool/claude/accounts", { label, token }))).id as string;

async function send(jwt: string, path = "/v1/messages") {
  const res = await fetch(`${w.stack.baseUrl}/api/v1/model-proxy/anthropic${path}`, {
    method: path === "/v1/models" ? "GET" : "POST",
    headers: {
      authorization: `Bearer ${jwt}`,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    ...(path === "/v1/models"
      ? {}
      : {
          body: JSON.stringify({
            model: "claude-opus-5-5",
            max_tokens: 64,
            stream: true,
            system: [{ type: "text", text: "You are Claude Code." }],
            messages: [{ role: "user", content: "Hello" }],
          }),
        }),
  });
  const text = await res.text();
  return { status: res.status, text };
}

const promptRow = async (id: string) =>
  (await w.su.query("select * from app.work_prompts where id = $1", [id])).rows[0] as Json;
const sessionRow = async (id: string) =>
  (await w.su.query("select * from app.work_sessions where id = $1", [id])).rows[0] as Json;

const started = (id: string, promptId: string) => w.device.event(id, { type: "prompt.started", promptId });
const completed = (id: string, promptId: string, extra: Json = {}) =>
  w.device.event(id, {
    type: "prompt.completed",
    promptId,
    usage: { inputTokens: 0, outputTokens: 0 },
    ...extra,
  });

/** A session with one running turn; `jwt` is the credential the CLI on the device was started with. */
async function running() {
  const s = await w.open();
  const p = await s.prompt();
  started(s.id, p.id);
  await eventually(async () => (await promptRow(p.id)).status === "running");
  return { ...s, promptId: p.id };
}

/** The runtime's own report of a turn that ended because the model was refused. */
const failed = (id: string, promptId: string) => {
  w.device.event(id, { type: "session.error", message: "Claude API error: authentication_failed" });
  completed(id, promptId, { isError: true });
};
const limited = () =>
  w.su.query(
    "update app.account_pool_accounts set cooldown_until = now() + interval '1 hour' where removed_at is null",
  );
const events = async (id: string, type: string) =>
  (
    await w.su.query(
      "select payload->'event' e from app.stream_events where stream_id = $1 and payload->'event'->>'type' = $2 order by seq",
      [`ws:${id}`, type],
    )
  ).rows.map((r) => r.e as Json);
const dto = async (id: string) =>
  (await ok(w.client.request("GET", `/api/v1/work-sessions/${id}`))).session as Json;
/** What the API does every minute, also after a restart: nothing of it lives in memory. */
async function sweep() {
  const { db, jobs } = w.stack.built.core;
  await db.withTenant({ organizationId: w.org, userId: null }, (tx) =>
    jobs.sendInTx(tx, "work_session.pause_scan", {}),
  );
  expect(await jobs.drain("work_session.pause_scan")).toBeGreaterThan(0);
}
const again = async (id: string) => {
  const cmd = (await w.device.command("prompt", id)) as Command;
  w.device.ack(cmd.id);
  return cmd.payload;
};
/** The device proves the old process is gone and runs its replacement in the same conversation. */
async function replaced(id: string) {
  const stop = (await w.device.command("session.stop", id)) as Command;
  expect(stop.payload).toEqual({ retireApprovalGeneration: 1 });
  w.device.send({
    type: "ack",
    commandId: stop.id,
    ok: true,
    retired: { sessionId: id, deviceGeneration: 1 },
  });
  const start = (await w.device.command("session.start", id)) as Command;
  w.device.ack(start.id);
  w.device.event(id, { type: "session.state", status: "idle" });
  return start.payload;
}
/** A turn that has met the accounts' usage limit and waits. */
async function waiting() {
  const s = await running();
  await limited();
  expect((await send(s.jwt)).status).toBe(429);
  failed(s.id, s.promptId);
  await eventually(async () => (await promptRow(s.promptId)).status === "queued");
  return s;
}

/** The credential a process of this session would hold had it been started `hours` ago. */
async function agedCredential(id: string, hours: number) {
  const row = await sessionRow(id);
  const past = createTokenService({
    auth: w.stack.built.core.identity.auth,
    env: w.stack.env,
    now: () => Date.now() - hours * 3_600_000,
  });
  return (
    await past.signModelProxyToken({
      use: "session",
      subject: id,
      deviceId: row.device_id,
      organizationId: w.org,
      runtime: "claude-code",
      epoch: row.proxy_epoch,
      owner: row.created_by,
    })
  ).token;
}

describe("a running turn keeps its credential while nobody lost a right", () => {
  it("cause 1: settings for the next turn (another model) do not cut the running one", async () => {
    await addToken("A", TA);
    const s = await running();
    expect((await send(s.jwt)).status).toBe(200);
    await w.su.query("update app.work_sessions set model = 'sonnet' where id = $1", [s.id]);
    expect((await send(s.jwt)).status).toBe(200);
  });

  it("cause 4: a turn older than the 12-hour credential goes on; an idle session does not", async () => {
    await addToken("A", TA);
    const s = await running();
    const old = await agedCredential(s.id, MODEL_PROXY_TOKEN_TTL_SECONDS / 3600 + 1);
    // The turn began while that credential was still good.
    await w.su.query(
      `with p as (update app.work_prompts set dispatched_at = now() - interval '2 hours' where id = $1 returning id)
       update app.device_commands c set created_at = now() - interval '2 hours' from p
        where c.kind = 'prompt' and c.payload->>'promptId' = p.id::text`,
      [s.promptId],
    );
    expect((await send(old)).status).toBe(200);
    completed(s.id, s.promptId);
    await eventually(async () => (await promptRow(s.promptId)).status === "completed");
    await w.su.query("update app.work_prompts set completed_at = now() - interval '1 day' where id = $1", [
      s.promptId,
    ]);
    expect((await send(old)).status).toBe(401);
  });

  it("cause 4: an expired credential never serves a turn that began after it expired", async () => {
    await addToken("A", TA);
    const s = await running();
    expect((await send(await agedCredential(s.id, 13))).status).toBe(401);
  });

  it("cause 2: background work of a finished turn goes on, paid by the person whose turn it was", async () => {
    await addToken("A", TA);
    const s = await running();
    completed(s.id, s.promptId);
    await eventually(async () => (await sessionRow(s.id)).status === "idle");
    expect((await send(s.jwt)).status).toBe(200);
    await expect.poll(s.rows, { timeout: 5000 }).toHaveLength(1);
    expect(await s.rows()).toMatchObject([{ requester_user_id: w.userId }]);
  });

  it("cause 2: the CLI's own start-up reads (no generation) are not refused after a first turn", async () => {
    await addToken("A", TA);
    const s = await running();
    completed(s.id, s.promptId);
    await eventually(async () => (await sessionRow(s.id)).status === "idle");
    await w.su.query("update app.work_prompts set completed_at = now() - interval '1 day' where id = $1", [
      s.promptId,
    ]);
    expect((await send(s.jwt, "/v1/models")).status).toBe(200);
  });

  it("two requests that meet the same limit both move to the next account", async () => {
    const a = await addToken("A", TA);
    await addToken("B", TB);
    const s = await running();
    expect((await sessionRow(s.id)).pool_account_id).toBe(a);
    await w.stack.upstream.setBehaviour("anthropic", TA, "limit_429");
    const all = await Promise.all(Array.from({ length: 6 }, () => send(s.jwt)));
    expect(all.map((r) => r.status)).toEqual(all.map(() => 200));
  });
});

describe("background work of a finished turn ends with the right it had", () => {
  const finished = async () => {
    await addToken("A", TA);
    const s = await running();
    completed(s.id, s.promptId);
    await eventually(async () => (await sessionRow(s.id)).status === "idle");
    expect((await send(s.jwt)).status).toBe(200);
    return s;
  };

  it("ends with the window, which no request renews", async () => {
    const s = await finished();
    await w.su.query(
      "update app.work_prompts set completed_at = now() - interval '4 hours 1 minute' where id = $1",
      [s.promptId],
    );
    expect(await send(s.jwt)).toMatchObject({ status: 401, text: expect.stringContaining("has ended") });
  });

  it("ends when a later turn was stopped, and when the session is archived", async () => {
    const s = await finished();
    const p = await s.prompt();
    started(s.id, p.id);
    completed(s.id, p.id, { interrupted: true });
    await eventually(async () => (await promptRow(p.id)).status === "cancelled");
    expect((await send(s.jwt)).status).toBe(401);
    const other = await finished();
    await ok(w.client.request("POST", `/api/v1/work-sessions/${other.id}/archive`));
    expect((await send(other.jwt)).status).toBe(401);
  });

  it("ends when its author may not run that turn any more", async () => {
    const s = await finished();
    await w.su.query("update app.work_prompts set permission_mode = 'auto' where id = $1", [s.promptId]);
    expect((await send(s.jwt)).status).toBe(401);
  });
});

describe("a turn that met the accounts' usage limit", () => {
  it("waits, says until when, and goes on in the same conversation once an account is added", async () => {
    await addToken("A", TA);
    const s = await waiting();
    const next = (
      await ok(w.client.request("POST", `/api/v1/work-sessions/${s.id}/prompts`, { body: "And then this." }))
    ).id as string;
    const seen = await dto(s.id);
    expect(seen).toMatchObject({
      status: "idle",
      lastError: null,
      waiting: { reason: "usage", promptId: s.promptId },
    });
    expect(Date.parse(seen.waiting.until)).toBeGreaterThan(Date.now() + 50 * 60_000);
    expect(await events(s.id, "session.error")).toEqual([]);
    expect(await events(s.id, "prompt.completed")).toMatchObject([{ promptId: s.promptId, paused: "usage" }]);
    await sweep();
    expect((await promptRow(s.promptId)).status).toBe("queued");

    await addToken("B", TB);
    await sweep();
    const sent = await again(s.id);
    // The prompt itself, ahead of the later message, as a continuation: its text is never sent a second time.
    expect(sent.promptId).toEqual(sentAgain(s.promptId));
    expect(sent.text).toContain("from where it stopped");
    expect(sent.text).not.toContain("Summarize a fixture.");
    started(s.id, s.promptId);
    await eventually(async () => (await promptRow(s.promptId)).status === "running");
    expect((await events(s.id, "prompt.started")).at(-1)).toMatchObject({
      promptId: s.promptId,
      resumed: true,
    });
    expect((await dto(s.id)).waiting).toBeNull();
    expect((await send(s.jwt)).status).toBe(200);
    await expect.poll(s.rows, { timeout: 5000 }).toHaveLength(1);
    await eventually(async () => (await promptRow(s.promptId)).pause.count === 0);
    completed(s.id, s.promptId);
    expect((await again(s.id)).promptId).toBe(next);
  });

  it("a member who may not queue is told why, and nothing is left behind", async () => {
    await addToken("A", TA);
    const s = await w.open();
    await limited();
    await w.su.query(
      "update app.permission_rules set effect = 'deny' where permission = 'work_session.queue'",
    );
    try {
      const res = await w.client.request("POST", `/api/v1/work-sessions/${s.id}/prompts`, { body: "First." });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ error: { code: "no_account" } });
      expect((await dto(s.id)).waiting).toBeNull();
    } finally {
      await w.su.query(
        "update app.permission_rules set effect = 'allow' where permission = 'work_session.queue'",
      );
    }
  });

  it("goes on when the reset has passed", async () => {
    await addToken("A", TA);
    const s = await waiting();
    await w.su.query("update app.account_pool_accounts set cooldown_until = now() - interval '1 second'");
    await sweep();
    expect((await again(s.id)).promptId).toEqual(sentAgain(s.promptId));
  });

  it("a prompt that never ran waits with its own text", async () => {
    await addToken("A", TA);
    const s = await w.open();
    await limited();
    const id = (
      await ok(w.client.request("POST", `/api/v1/work-sessions/${s.id}/prompts`, { body: "First words." }))
    ).id as string;
    expect(await promptRow(id)).toMatchObject({ status: "queued", pause: { reason: "usage" } });
    await w.su.query("update app.account_pool_accounts set cooldown_until = null");
    await sweep();
    expect(await again(s.id)).toMatchObject({ promptId: id, text: "First words." });
  });

  it("the person continues now or stops waiting; nobody outside the session can", async () => {
    await addToken("A", TA);
    const s = await waiting();
    await w.su.query("update app.account_pool_accounts set cooldown_until = null");
    const foreign = await w.other.client.request("POST", `/api/v1/work-sessions/${s.id}/continue`);
    expect(foreign.status).toBe(404);
    await ok(w.client.request("POST", `/api/v1/work-sessions/${s.id}/continue`));
    expect((await again(s.id)).promptId).toEqual(sentAgain(s.promptId));

    const t = await waiting();
    await ok(w.client.request("POST", `/api/v1/work-sessions/${t.id}/interrupt`));
    expect((await dto(t.id)).waiting).toBeNull();
    await w.su.query("update app.account_pool_accounts set cooldown_until = null");
    await sweep();
    expect((await promptRow(t.promptId)).status).toBe("cancelled");
  });

  it("a message that the runtime dropped fails, and goes again only when a person asks (ADR-0207)", async () => {
    await addToken("A", TA);
    const s = await running();
    const drop = async (promptId: string) => {
      w.device.event(s.id, { type: "session.error", message: MESSAGE_SKIPPED_MESSAGE });
      completed(s.id, promptId, { isError: true });
      await eventually(async () => (await promptRow(promptId)).status === "failed");
    };
    const goOn = () => w.client.request("POST", `/api/v1/work-sessions/${s.id}/continue`);
    await drop(s.promptId);
    await sweep();
    expect(await dto(s.id)).toMatchObject({ status: "idle", lastError: MESSAGE_SKIPPED_MESSAGE });
    expect((await promptRow(s.promptId)).status).toBe("failed");

    expect((await w.other.client.request("POST", `/api/v1/work-sessions/${s.id}/continue`)).status).toBe(404);
    await ok(goOn());
    // The same words, with an id that the runtime has not had.
    expect(await again(s.id)).toMatchObject({
      promptId: sentAgain(s.promptId),
      text: "Summarize a fixture.",
    });
    expect((await dto(s.id)).lastError).toBeNull();
    // Once is enough.
    await ok(goOn());
    started(s.id, s.promptId);
    completed(s.id, s.promptId);
    await eventually(async () => (await promptRow(s.promptId)).status === "completed");

    // A later message that ran leaves nothing to try again.
    const next = await s.prompt();
    await drop(next.id);
    const last = await s.prompt();
    started(s.id, last.id);
    completed(s.id, last.id);
    await eventually(async () => (await promptRow(last.id)).status === "completed");
    expect((await dto(s.id)).lastError).toBeNull();
    await ok(goOn());
    expect((await promptRow(next.id)).status).toBe("failed");
  });

  it("what a Stop had to say is gone once it is no longer true (ADR-0207)", async () => {
    await addToken("A", TA);
    const s = await running();
    const say = (message: string) => w.device.event(s.id, { type: "session.error", message });
    say(STOP_UNPROVEN_MESSAGE);
    await eventually(async () => (await dto(s.id)).lastError === STOP_UNPROVEN_MESSAGE);
    completed(s.id, s.promptId, { isError: true, interrupted: true });
    await eventually(async () => (await promptRow(s.promptId)).status === "cancelled");
    expect(await dto(s.id)).toMatchObject({ status: "idle", lastError: null });

    const next = await s.prompt();
    started(s.id, next.id);
    say(BACKGROUND_ENDED_MESSAGE);
    completed(s.id, next.id, { isError: true, interrupted: true });
    await eventually(async () => (await promptRow(next.id)).status === "cancelled");
    expect((await dto(s.id)).lastError).toBe(BACKGROUND_ENDED_MESSAGE);
    const last = await s.prompt();
    started(s.id, last.id);
    completed(s.id, last.id);
    await eventually(async () => (await promptRow(last.id)).status === "completed");
    expect((await dto(s.id)).lastError).toBeNull();
  });

  it("a person's Stop, an archive and a lost right are not undone", async () => {
    await addToken("A", TA);
    const s = await running();
    await limited();
    expect((await send(s.jwt)).status).toBe(429);
    await ok(w.client.request("POST", `/api/v1/work-sessions/${s.id}/interrupt`));
    failed(s.id, s.promptId);
    await eventually(async () => (await promptRow(s.promptId)).status === "failed");

    const archived = await waitingAfterReset();
    await ok(w.client.request("POST", `/api/v1/work-sessions/${archived.id}/archive`));
    await w.su.query("update app.account_pool_accounts set cooldown_until = null");
    await sweep();
    expect((await promptRow(archived.promptId)).status).toBe("cancelled");

    const revoked = await waitingAfterReset();
    await w.su.query("update app.account_pool_accounts set cooldown_until = null");
    // Its author may not run a turn of this mode any more: the ordinary dispatch refuses it.
    await w.su.query("update app.work_prompts set author_user_id = $2 where id = $1", [
      revoked.promptId,
      w.other.userId,
    ]);
    await sweep();
    expect((await promptRow(revoked.promptId)).status).toBe("failed");
  });
});

async function waitingAfterReset() {
  await w.su.query("update app.account_pool_accounts set cooldown_until = null");
  return waiting();
}

describe("a turn whose credential was refused", () => {
  /** The process holds a credential of an earlier epoch. */
  const refused = async (s: { id: string; jwt: string; promptId: string }) => {
    await w.su.query("update app.work_sessions set proxy_epoch = uuidv7() where id = $1", [s.id]);
    expect((await send(s.jwt)).status).toBe(401);
    failed(s.id, s.promptId);
    await eventually(async () => (await promptRow(s.promptId)).status !== "running");
  };

  it("gets a new process with a new credential in the same conversation and goes on", async () => {
    await addToken("A", TA);
    const s = await running();
    await refused(s);
    expect(await promptRow(s.promptId)).toMatchObject({ status: "queued", pause: { reason: "access" } });
    const start = await replaced(s.id);
    expect(start.resumeRuntimeSessionId).toBe(`local-${s.id}`);
    expect(start.account.token).not.toBe(s.jwt);
    const sent = await again(s.id);
    expect(sent).toMatchObject({
      promptId: sentAgain(s.promptId),
      text: expect.stringContaining("from where it stopped"),
    });
    started(s.id, s.promptId);
    await eventually(async () => (await promptRow(s.promptId)).status === "running");
    expect((await send(start.account.token)).status).toBe(200);
    expect((await send(s.jwt)).status).toBe(401);
    const stored = await w.su.query(
      `select (select count(*) from app.stream_events where payload::text like '%' || $1 || '%')::int
            + (select count(*) from app.device_commands where payload::text like '%' || $1 || '%')::int
            + (select count(*) from app.work_prompts p where to_jsonb(p)::text like '%' || $1 || '%')::int
            + (select count(*) from app.audit_events where metadata::text like '%' || $1 || '%')::int n`,
      [start.account.token],
    );
    expect(stored.rows[0].n).toBe(0);
  });

  it("stops after three attempts in a row and a message of the person goes on", async () => {
    await addToken("A", TA);
    let s = await running();
    for (let attempt = 0; attempt < 3; attempt++) {
      await refused(s);
      await w.su.query(
        "update app.work_prompts set pause = pause || '{\"retryAt\":null}'::jsonb where id = $1 and status = 'queued'",
        [s.promptId],
      );
      await sweep();
      const start = await replaced(s.id);
      expect((await again(s.id)).promptId).toEqual(sentAgain(s.promptId));
      started(s.id, s.promptId);
      await eventually(async () => (await promptRow(s.promptId)).status === "running");
      s = { ...s, jwt: start.account.token };
    }
    await refused(s);
    expect((await promptRow(s.promptId)).status).toBe("failed");
    expect(await dto(s.id)).toMatchObject({
      status: "idle",
      waiting: null,
      lastError: expect.stringContaining("Send a message to continue"),
    });
    await ok(w.client.request("POST", `/api/v1/work-sessions/${s.id}/prompts`, { body: "Go on." }));
    expect(await again(s.id)).toMatchObject({ text: "Go on." });
  });

  it("each refusal has its own sentence and its own reason code in the log, ids only", async () => {
    await addToken("A", TA);
    const s = await running();
    const from = w.stack.logs.length;
    const old = await send(await agedCredential(s.id, 13));
    await w.su.query("update app.work_sessions set proxy_epoch = uuidv7() where id = $1", [s.id]);
    const replacedEpoch = await send(s.jwt);
    expect([old.status, replacedEpoch.status]).toEqual([401, 401]);
    expect(old.text).not.toBe(replacedEpoch.text);
    for (const text of [old.text, replacedEpoch.text]) expect(text).not.toMatch(/start or resume/i);
    const lines = w.stack.logs.slice(from).filter((l) => l.includes("model proxy request refused"));
    const reasons = lines.map((l) => (JSON.parse(l) as Json).reason);
    expect(new Set(reasons).size).toBe(2);
    for (const line of lines) {
      expect(line).toContain(s.id);
      expect(line).not.toContain(s.jwt);
    }
  });

  it("the turn of a former owner is refused and not taken up again", async () => {
    await addToken("A", TA);
    const s = await running();
    await w.su.query("update app.work_sessions set proxy_epoch = uuidv7(), created_by = $2 where id = $1", [
      s.id,
      w.other.userId,
    ]);
    expect((await send(s.jwt)).status).toBe(401);
    expect((await promptRow(s.promptId)).pause).toBeNull();
    await w.su.query("update app.work_sessions set created_by = $2 where id = $1", [s.id, w.userId]);
  });
});

/** Kept last: each case takes a right away for good. */
describe("a waiting session never outlives the right it needs", () => {
  const deactivate = (active: boolean) =>
    w.su.query(
      "update app.org_members set deactivated_at = case when $2 then null else now() end where user_id = $1",
      [w.userId, active],
    );
  const prompts = (id: string) => w.device.pending("prompt").filter((c) => c.sessionId === id);

  it("a transferred session replaces its process before its next turn", async () => {
    await addToken("A", TA);
    const s = await running();
    completed(s.id, s.promptId);
    await eventually(async () => (await sessionRow(s.id)).status === "idle");
    // What Assign to me writes (`computeTransfer`).
    await w.su.query("update app.work_sessions set proxy_epoch = uuidv7(), relaunch = 'due' where id = $1", [
      s.id,
    ]);
    await ok(w.client.request("POST", `/api/v1/work-sessions/${s.id}/prompts`, { body: "Next." }));
    const start = await replaced(s.id);
    expect(start.resumeRuntimeSessionId).toBe(`local-${s.id}`);
    const next = await again(s.id);
    expect(next.text).toBe("Next.");
    started(s.id, next.promptId);
    await eventually(async () => (await promptRow(next.promptId)).status === "running");
    expect((await send(start.account.token)).status).toBe(200);
    expect((await send(s.jwt)).status).toBe(401);
    completed(s.id, next.promptId);
    await eventually(async () => (await sessionRow(s.id)).status === "idle");
  });

  it("another organization neither sees nor continues it", async () => {
    await addToken("A", TA);
    const s = await waiting();
    const orgB = await moveToNewOrganization(w.su, w.other.userId, "admin");
    for (const action of ["continue", "interrupt"])
      expect((await w.other.client.request("POST", `/api/v1/work-sessions/${s.id}/${action}`)).status).toBe(
        404,
      );
    const seen = await w.stack.built.core.db.withTenant(
      { organizationId: orgB, userId: null },
      async (tx) => {
        const own = await tx.execute(sql`select id from app.work_prompts where pause is not null`);
        const touched = await tx.execute(
          sql`update app.work_prompts set pause = null where id = ${s.promptId} returning id`,
        );
        return own.rows.length + touched.rows.length;
      },
    );
    expect(seen).toBe(0);
    expect(await promptRow(s.promptId)).toMatchObject({ status: "queued", pause: { reason: "usage" } });
    expect(prompts(s.id)).toEqual([]);
    await ok(w.client.request("POST", `/api/v1/work-sessions/${s.id}/interrupt`));
  });

  it("an unpaired device's session is over", async () => {
    await addToken("A", TA);
    const s = await waitingAfterReset();
    const { device_id } = await sessionRow(s.id);
    await ok(w.client.request("DELETE", `/api/v1/devices/${device_id}`));
    await w.su.query("update app.account_pool_accounts set cooldown_until = null");
    await sweep().catch(() => {});
    expect((await sessionRow(s.id)).status).toBe("failed");
    expect(prompts(s.id)).toEqual([]);
    expect((await send(s.jwt)).status).toBe(401);
  });

  // Last: a frame of the device that arrives while its owner is deactivated closes its link, as it must.
  it("a removed member's turn is not continued", async () => {
    // The case before took the only computer away.
    Object.assign(w, await attachUsageDevice(w.stack, w.su, admin, w.client, true));
    const s = await waitingAfterReset();
    await w.su.query("update app.account_pool_accounts set cooldown_until = null");
    await deactivate(false);
    try {
      await sweep();
      expect(["failed", "cancelled", "queued"]).toContain((await promptRow(s.promptId)).status);
      expect(prompts(s.id)).toEqual([]);
      expect((await send(s.jwt)).status).toBe(401);
    } finally {
      await deactivate(true);
    }
  });
});
