import { createHash, randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { privatePrompt, runProbes, syntheticAnswer } from "../../../../../scripts/chmu-probes";
import { startPrivateWorld } from "../../testing-private-chat";
import { ok } from "../../testing-sandbox";
import { startTestInference } from "../../testing-search-tei";

it("finds a durable positive control but no private input, output or content hashes in application or job storage", async () => {
  const tei = await startTestInference();
  const w = await startPrivateWorld(tei.url);
  try {
    const signals = runProbes();
    const ordinary = "regular-" + signals.earlier,
      marker = `[[private:${privatePrompt(signals.prompt)}]]`;
    await ok(
      w.user.request("POST", "/api/v1/ai-chats", {
        body: ordinary,
        clientMessageId: randomUUID(),
        model: { backend: "mock", provider: "mock", modelId: "mock-1" },
      }),
      201,
    );
    expect((await w.su.query("select 1 from app.messages where body=$1", [ordinary])).rowCount).toBe(1);
    const { leaseId } = await w.open();
    const r = await w.turn(leaseId, marker);
    const output = (await r.text())
      .trim()
      .split("\n")
      .map((s) => JSON.parse(s) as { type: string; text?: string })
      .filter((e) => e.type === "delta")
      .map((e) => e.text)
      .join("");
    expect(output === syntheticAnswer(signals.prompt)).toBe(true);
    await ok(w.control("end", { leaseId }));
    const needles = [
      marker,
      output,
      ...[marker, output].map((text) => createHash("sha256").update(text).digest("hex")),
    ];
    const { core } = w.stack.built;
    const k = `ordinary${randomUUID().replaceAll("-", "")}`;
    const channel = await ok(
      w.user.request("POST", "/api/v1/channels", { name: "ordinary", visibility: "private" }),
    );
    const message = await ok(
      w.user.request("POST", `/api/v1/conversations/${channel.id}/messages`, { body: k }),
    );
    await ok(w.user.request("PATCH", `/api/v1/messages/${message.id}`, { body: `${k} revised` }));
    const seen = await ok(w.user.request("GET", `/api/v1/search/messages?q=${k}`));
    expect(JSON.stringify(seen).includes(k)).toBe(true);
    await core.db.withTenant({ organizationId: w.organizationId, userId: null }, (tx) =>
      core.jobs.sendInTx(tx, "search.sweep", {}),
    );
    expect(await core.jobs.drain("search.sweep")).toBeGreaterThan(0);
    await core.jobs.drain("search.backfill");
    await core.jobs.drain("search.document");
    await core.jobs.drain("search.embed");
    const embedded = JSON.stringify(tei.requests);
    expect(embedded.includes(k)).toBe(true);
    expect(needles.some((n) => embedded.includes(n))).toBe(false);
    const bus = core.bus.pub;
    const control = `control:${randomUUID()}`;
    await bus.set(control, k, { EX: 60 });
    let found = false;
    for (const key of await bus.keys("*")) {
      const type = await bus.type(key);
      const data =
        type === "string"
          ? await bus.get(key)
          : type === "hash"
            ? await bus.hGetAll(key)
            : type === "set"
              ? await bus.sMembers(key)
              : type === "zset"
                ? await bus.zRange(key, 0, -1)
                : type === "list"
                  ? await bus.lRange(key, 0, -1)
                  : type === "stream"
                    ? await bus.xRange(key, "-", "+")
                    : null;
      const text = JSON.stringify([key, data]);
      found ||= text.includes(k);
      expect(needles.some((n) => text.includes(n))).toBe(false);
    }
    expect(found).toBe(true);
    for (const path of [`/api/v1/conversations/${leaseId}/messages`, `/api/v1/ai-chats/${leaseId}`]) {
      expect((await w.user.request("GET", path)).status).toBe(404);
    }
    // Catalog names only. Neither raw values nor content-bearing rows leave the test DB.
    const tables = await w.su.query(
      "select format('%I.%I',schemaname,tablename) as name from pg_tables where schemaname in ('app','pgboss')",
    );
    expect(tables.rowCount).toBeGreaterThan(20);
    for (const { name } of tables.rows) {
      const result = await w.su.query(
        `select exists(select 1 from ${name} r where to_jsonb(r)::text like any($1::text[])) as found`,
        [needles.map((n) => `%${n}%`)],
      );
      expect(result.rows[0].found, String(name)).toBe(false);
    }
    expect(w.stack.logs.some((line) => needles.some((n) => line.includes(n)))).toBe(false);
  } finally {
    await w.stop();
    await tei.close();
  }
}, 180_000);

import { startSecondInstance } from "../../testing-ai";
import { growthWorker } from "../../testing-growth-worker";
import { startGrowthWorld } from "../../testing-memory-growth";
import { syntheticReview } from "../../testing-private-chat";
import { checkObjects, inspectPrivateTurn, runObservers } from "../../testing-private-observers";

it("leaves only ordinary content for learning, activity, digest, scheduled sweeps, replay and object storage", async () => {
  const s = await startGrowthWorld({ storage: true });
  let replica: Awaited<ReturnType<typeof startSecondInstance>> | undefined;
  try {
    const logs: string[] = [];
    replica = await startSecondInstance(
      s.stack,
      {
        OCW_INCOGNITO_REVIEWS: [syntheticReview(s.fake.baseUrl)],
        LOG_LEVEL: "debug",
      },
      {
        write: (line) => {
          logs.push(line);
        },
      },
    );
    const worker = growthWorker(s);
    await worker.enroll({ style: true });
    const input = "[[private:" + randomUUID() + "]]";
    const { leaseId, output } = await inspectPrivateTurn(s, replica.baseUrl, input);
    expect(/^response-[a-f0-9]{64}$/u.test(output)).toBe(true);
    const protectedValues = [
      input,
      output,
      ...[input, output].map((v) => createHash("sha256").update(v).digest("hex")),
    ];
    const contaminated = (data: unknown) => {
      const text = JSON.stringify(data);
      return protectedValues.some((value) => text.includes(value));
    };
    const ordinary = "Open a weekly update with the decisions that still need review.";
    const id = await s.post(ordinary, { conv: s.conv.dm });
    const done = await s.su.query(
      "update app.agent_turns set done_at=now() where organization_id=$1 and message_id=$2 and done_at is null",
      [s.orgA, id],
    );
    expect(done.rowCount).toBe(1);
    const { runId } = await worker.queue();
    await worker.drain();
    expect((await worker.detail(runId)).state).toBe("completed");
    for (const purpose of ["private", "style"] as const) {
      const requests = s.requests(purpose);
      expect(JSON.stringify(requests).includes(ordinary)).toBe(true);
      expect(contaminated(requests)).toBe(false);
    }
    const results = await runObservers(s);
    expect(results.observed).toBeGreaterThan(0);
    expect(contaminated(results.frames)).toBe(false);
    expect(contaminated(results.digest)).toBe(false);
    const objects = await checkObjects(s, protectedValues);
    expect(objects).toMatchObject({ ordinary: true, private: false });
    expect(objects.count).toBeGreaterThan(1);
    const tables = await s.su.query(
      "select format('%I.%I',schemaname,tablename) as name from pg_tables where schemaname in ('app','pgboss')",
    );
    for (const { name } of tables.rows) {
      const result = await s.su.query(
        `select exists(select 1 from ${name} r where to_jsonb(r)::text like any($1::text[])) as found`,
        [protectedValues.map((v) => "%" + v + "%")],
      );
      expect(result.rows[0].found, String(name)).toBe(false);
    }
    const turns = await s.su.query(
      "select count(*)::int n from app.agent_turns where conversation_id=$1 or message_id=$1",
      [leaseId],
    );
    expect(turns.rows).toEqual([{ n: 0 }]);
    expect(logs.length).toBeGreaterThan(0);
    expect(contaminated(logs)).toBe(false);
  } finally {
    try {
      await replica?.stop();
    } finally {
      await s.stop();
    }
  }
}, 180_000);
