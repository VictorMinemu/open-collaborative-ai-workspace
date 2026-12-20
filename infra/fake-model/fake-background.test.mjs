import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { test } from "node:test";
import { createFakeBackground } from "./fake-background.mjs";
import { createFakeModelServer } from "./server.mjs";

async function fake(t) {
  const s = createFakeModelServer();
  s.listen(0, "127.0.0.1");
  await once(s, "listening");
  t.after(async () => {
    s.closeAllConnections();
    await new Promise((done) => s.close(done));
  });
  const root = `http://127.0.0.1:${s.address().port}`;
  const api = "/__fake/background";
  const post = (url, body, signal) =>
    fetch(root + url, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
      signal,
    });
  return {
    plan: (body) => post(`${api}/proof`, body),
    proof: async () => (await fetch(`${root + api}/proof`)).json(),
    signal: async (id, stage) =>
      fetch(`${root + api}/proof/${id}/${stage}`, { signal: AbortSignal.timeout(7000) }),
    model: (text, offered, signal) =>
      post(
        "/v1/chat/completions",
        {
          model: "mock-1",
          messages: [{ role: "user", content: text }],
          tools: offered.map((name) => ({ type: "function", function: { name } })),
        },
        signal,
      ),
    turn: (messages, offered) =>
      post("/v1/chat/completions", {
        model: "mock-1",
        messages,
        tools: offered.map((name) => ({ type: "function", function: { name } })),
      }),
    hold: (lane, signal) =>
      post(
        "/v1/chat/completions",
        { model: "ocw-fake", messages: [{ role: "user", content: `[[bg-hold:${lane}]] PRIVATE_CANARY` }] },
        signal,
      ),
    release: (lane) => post(`${api}/release`, { lane }),
    stats: async () => (await fetch(root + api)).json(),
    wait: async (count, aborted = 0) =>
      (
        await fetch(`${root + api}/barrier?arrived=${count}&aborted=${aborted}`, {
          signal: AbortSignal.timeout(10000),
        })
      ).json(),
    holdNext: (body) => post(`${api}/hold-next`, body),
    generate: (body) => post(`${api}/generate`, body),
  };
}

test("two independent model requests enter together, complete in reverse and a stopped request never settles", async (t) => {
  const f = await fake(t);
  const a = randomUUID(),
    b = randomUUID();
  const first = f.hold(a),
    second = f.hold(b);
  try {
    const held = await f.wait(2);
    assert.deepEqual(new Set(held.held), new Set([a, b]));
    assert.equal(held.settled, 0);
    assert.equal((await f.release(b)).status, 204);
    assert.equal((await second).status, 200);
    assert.deepEqual((await f.stats()).held, [a]);
    assert.equal((await f.release(a)).status, 204);
    assert.equal((await first).status, 200);
    const controller = new AbortController();
    const aborted = f.hold(randomUUID(), controller.signal);
    await f.wait(3);
    controller.abort();
    await assert.rejects(aborted, { name: "AbortError" });
    const after = await f.wait(3, 1);
    assert.deepEqual(after, { arrived: 3, settled: 2, aborted: 1, held: [], generations: 0 });
    assert.ok(!JSON.stringify(after).includes("PRIVATE_CANARY"));
  } finally {
    await Promise.allSettled([f.release(a), f.release(b), first, second]);
  }
});

test("enforces a single bounded synthetic generation with no implicit retry or fallback", async (t) => {
  const f = await fake(t);
  const input = {
    model: "ocw-bounded-v1",
    generationId: randomUUID(),
    input: "check",
    maxInputTokens: 5,
    maxOutputTokens: 1,
    maxCalls: 1,
  };
  for (const bad of [
    { maxInputTokens: 4 },
    { maxOutputTokens: 2 },
    { model: "unknown" },
    { maxCalls: 2 },
    { retry: 1 },
    { input: "b".repeat(1025), maxInputTokens: 1025 },
  ]) {
    assert.equal((await f.generate({ ...input, ...bad })).status, 422);
  }
  assert.equal((await f.stats()).generations, 0);
  const good = await f.generate(input);
  assert.equal(good.status, 200);
  assert.deepEqual(await good.json(), {
    generationId: input.generationId,
    assessment: "review",
    inputTokens: 5,
    outputTokens: 1,
    cachedTokens: 0,
    reasoningTokens: 0,
  });
  assert.equal((await f.generate(input)).status, 409);
  assert.equal((await f.stats()).generations, 1);
});

test("a bounded check holds its exact allowance until released and refuses duplicate generations", async (t) => {
  const f = await fake(t),
    lane = randomUUID();
  const input = {
    model: "ocw-bounded-v1",
    generationId: randomUUID(),
    input: "check",
    maxInputTokens: 5,
    maxOutputTokens: 1,
    maxCalls: 1,
  };
  assert.equal((await f.holdNext({ lane, model: "other" })).status, 422);
  assert.equal((await f.holdNext({ lane })).status, 204);
  assert.equal((await f.holdNext({ lane: randomUUID() })).status, 409);
  const running = f.generate(input);
  try {
    assert.deepEqual((await f.wait(1)).held, [lane]);
    assert.equal((await f.stats()).generations, 0);
    assert.equal((await f.generate(input)).status, 409);
    assert.equal((await f.release(lane)).status, 204);
    assert.equal((await running).status, 200);
    assert.equal((await f.stats()).generations, 1);
    assert.equal((await f.generate({ ...input, generationId: randomUUID() })).status, 200);
  } finally {
    await f.release(lane);
    await running.catch(() => {});
  }
});

test("the offline fixture finds the mission in structured context but never dispatches a lane from tool history", async (t) => {
  const f = await fake(t),
    id = randomUUID(),
    first = randomUUID(),
    second = randomUUID(),
    anchor = randomUUID();
  assert.equal((await f.plan({ id, first, second, anchor, queued: false })).status, 201);
  const user = { role: "user", content: "Continue your task." };
  const request = await f.turn(
    [
      { role: "system", content: `Your task: Review the deadline [[bg-parent:${id}]]` },
      { role: "assistant", content: `[[bg-child:${first}]]` },
      { role: "tool", content: `[[bg-child:${second}]]` },
      user,
    ],
    ["ocw_subagent_launch"],
  );
  const response = await request.json();
  assert.equal(response.choices[0].message.tool_calls?.[0].function.name, "ocw_subagent_launch");
  assert.deepEqual(
    (await f.proof()).events.map((e) => e.event),
    ["launch"],
  );
  await f.turn([user], []);
  assert.equal((await f.proof()).events.at(-1).event, "unmatched");
});

test("a private assignment must identify just one sibling, even when OpenClaw appends a separate user prompt", async (t) => {
  const f = await fake(t),
    id = randomUUID(),
    first = randomUUID(),
    second = randomUUID(),
    anchor = randomUUID();
  assert.equal((await f.plan({ id, first, second, anchor, queued: false })).status, 201);
  const assignment = (lane) => ({
    role: "user",
    content: [
      { type: "text", text: JSON.stringify({ assignment: `Review the deadline for record ${lane}` }) },
    ],
  });
  const example = (...lanes) =>
    f.turn(
      [...lanes.map(assignment), { role: "user", content: "Check this assignment." }],
      ["ocw_subagent_result"],
    );
  assert.equal((await example(first, second)).status, 409);
  assert.equal((await f.proof()).events.at(-1).event, "crossed");
  const left = example(first),
    right = example(second);
  assert.equal((await f.signal(id, "overlap")).status, 200);
  await f.release(second);
  await f.release(first);
  assert.equal((await left).status, 200);
  assert.equal((await right).status, 200);
});
test("recognizes the real task finish sentence, never a refusal or an unrelated tool response", async (t) => {
  const f = await fake(t),
    id = randomUUID(),
    first = randomUUID(),
    second = randomUUID(),
    anchor = randomUUID();
  assert.equal((await f.plan({ id, first, second, anchor, queued: false })).status, 201);
  const root = `[[bg-parent:${id}]]`;
  for (let i = 0; i < 3; i++) await f.model(root, ["ocw_subagent_launch"]);
  await f.model(root, ["ocw_task_finish"]);
  const result = async (content) =>
    f.turn(
      [
        { role: "user", content: root },
        { role: "tool", content },
      ],
      ["ocw_task_finish"],
    );
  await result('{"ok":true}');
  assert.equal((await f.proof()).events.at(-1).event, "rejected");
  await result("Task ended as blocked. Tell the person what you need from them to go on.");
  assert.equal((await f.proof()).events.at(-1).event, "finished");
});

test("an offline review must carry its one date, criterion and assignment without any tools or helper input", async (t) => {
  const f = await fake(t);
  const id = randomUUID(),
    criterion = randomUUID(),
    nonce = randomUUID();
  const setup = { kind: "review", id, criterion, nonce };
  assert.equal((await f.plan({ ...setup, url: "ignored" })).status, 422);
  assert.equal((await f.plan(setup)).status, 201);
  const assignment = `Check the due date for case ${nonce}`;
  const reference = { kind: "date", id, version: "1" };
  const data = {
    assignment,
    criteria: [{ id: criterion, label: "Confirm due date" }],
    references: [reference],
  };
  const request = (body, names = []) => f.model(JSON.stringify(body), names);
  assert.equal((await request(data, ["ocw_subagent_launch"])).status, 409);
  assert.equal((await request({ ...data, criteria: [] })).status, 409);
  assert.equal((await request({ ...data, references: [] })).status, 409);
  const result = await (await request(data)).json();
  const assessment = JSON.parse(result.choices[0].message.content);
  assert.deepEqual(assessment, {
    items: [{ criterionId: criterion, outcome: "review", references: [reference] }],
  });
  assert.equal((await f.signal(id, "reviewed")).status, 200);
  assert.equal((await request(data)).status, 409);
  assert.equal((await f.proof()).events.filter((e) => e.event === "reviewed").length, 1);
});

test("answers addressed parent turns explicitly so the installed runtime never needs a recovery generation", async (t) => {
  const f = await fake(t);
  const id = randomUUID(),
    first = randomUUID(),
    second = randomUUID(),
    anchor = randomUUID();
  await f.plan({ id, first, second, anchor, queued: false });
  const root = `[[bg-parent:${id}]]`;
  const launch = () => f.model(root, ["ocw_subagent_launch"]);
  await launch();
  await launch();
  const yielded = await (await launch()).json();
  assert.equal(
    yielded.choices[0].message.content,
    "I will compare the dates when both checks have finished.",
  );
  await f.model(root, ["ocw_task_finish"]);
  const finished = await (
    await f.turn(
      [
        { role: "user", content: root },
        {
          role: "tool",
          content: "Task ended as blocked. Tell the person what you need from them to go on.",
        },
      ],
      ["ocw_task_finish"],
    )
  ).json();
  assert.equal(finished.choices[0].message.content, "Which date should I use for the delivery?");
});

test("a stopped review is observed as a connection abort and never as an accepted result", async (t) => {
  const f = await fake(t);
  const id = randomUUID(),
    criterion = randomUUID(),
    nonce = randomUUID();
  assert.equal((await f.plan({ kind: "heldReview", id, criterion, nonce })).status, 201);
  const controller = new AbortController();
  const waiting = f.model(
    JSON.stringify({
      assignment: `Check the due date for case ${nonce}`,
      criteria: [{ id: criterion, label: "Confirm date" }],
      references: [{ kind: "date", id, version: "1" }],
    }),
    [],
    controller.signal,
  );
  const stopped = assert.rejects(waiting, { name: "AbortError" });
  assert.equal((await f.signal(id, "reviewStarted")).status, 200);
  controller.abort();
  await stopped;
  assert.equal((await f.signal(id, "reviewStopped")).status, 200);
  assert.deepEqual(
    (await f.proof()).events.map((e) => e.event),
    ["start", "abort"],
  );
});

test("the root case queues an instruction only after both model calls are held", async () => {
  const id = randomUUID(),
    first = randomUUID(),
    second = randomUUID(),
    anchor = randomUUID();
  let input = { id, first, second, anchor, queued: true };
  const f = createFakeBackground({ readBody: async () => input, sendJson: () => {} });
  await f.handleFakeBackground({ method: "POST" }, new EventEmitter(), {
    pathname: "/__fake/background/proof",
  });
  const turn = (content, name) =>
    f.beforeCompletion(
      new EventEmitter(),
      {
        tools: [{ function: { name } }],
        messages: [
          { role: "user", content },
          { role: "tool", content: JSON.stringify({ ok: true, helperId: anchor }) },
        ],
      },
      content,
    );
  const root = `[[bg-parent:${id}]]`;
  await turn(root, "ocw_subagent_launch");
  await turn(root, "ocw_subagent_launch");
  let ready = false;
  const send = turn(root, "ocw_subagent_send").then((step) => {
    ready = true;
    return step;
  });
  const start = (id) => turn(`Review the deadline for record ${id}`, "ocw_subagent_result");
  const a = start(first);
  await new Promise((resolve) => setImmediate(resolve));
  const early = ready;
  const b = start(second);
  try {
    assert.equal(early, false);
    const step = await send;
    assert.equal(step.call.name, "ocw_subagent_send");
    assert.equal(step.call.args.helperId, anchor);
  } finally {
    for (const lane of [first, second]) {
      input = { lane };
      await f.handleFakeBackground({ method: "POST" }, new EventEmitter(), {
        pathname: "/__fake/background/release",
      });
    }
    await Promise.allSettled([a, b, send]);
  }
});

test("a local fixture deadline cannot stand in for an upstream cancellation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const id = randomUUID(),
    first = randomUUID();
  const setup = { id, first, second: randomUUID(), anchor: randomUUID(), queued: false };
  const replies = [];
  const f = createFakeBackground({
    readBody: async () => setup,
    sendJson: (_res, status, body) => replies.push({ status, body }),
  });
  const path = { pathname: "/__fake/background/proof" };
  const res = new EventEmitter();
  res.destroy = () => res.emit("close");
  await f.handleFakeBackground({ method: "POST" }, res, path);
  assert.equal(replies[0].status, 201);
  const held = f.beforeCompletion(
    res,
    {
      tools: [{ function: { name: "ocw_subagent_result" } }],
      messages: [{ role: "user", content: `Review the deadline for record ${first}` }],
    },
    "",
  );
  t.mock.timers.tick(90_000);
  assert.equal(await held, false);
  await f.handleFakeBackground({ method: "GET" }, res, path);
  assert.deepEqual(
    replies[1].body.events.map((e) => e.event),
    ["start", "expired"],
  );
});

test("the offline fixture counts actual overlapping provider requests and never supplies a missing tool", async (t) => {
  const f = await fake(t),
    id = randomUUID(),
    first = randomUUID(),
    second = randomUUID(),
    anchor = randomUUID();
  const plan = { id, first, second, anchor, queued: false };
  assert.equal((await f.plan({ ...plan, key: "removed" })).status, 422);
  assert.equal((await f.plan({ ...plan, first: second })).status, 422);
  assert.equal((await f.plan(plan)).status, 201);
  const root = `Review the deadline [[bg-parent:${id}]]`;
  const disabled = await f.model(root, []);
  assert.equal(disabled.status, 409);
  assert.equal((await f.proof()).events.at(-1).event, "missing");
  const tool = async (request) => {
    const reply = await (await request).json(),
      call = reply.choices[0].message.tool_calls[0].function;
    return { name: call.name, args: JSON.parse(call.arguments) };
  };
  const a = await tool(f.model(root, ["ocw_subagent_launch"]));
  const b = await tool(f.model(root, ["ocw_subagent_launch"]));
  assert.equal(a.name, "ocw_subagent_launch");
  assert.equal(b.name, a.name);
  assert.notEqual(a.args.name, b.args.name);
  assert.match(a.args.assignment, new RegExp(first));
  assert.match(b.args.assignment, new RegExp(second));
  const agent = (r) => tool(f.model(r.args.assignment, ["ocw_subagent_result"]));
  const aa = agent(a),
    bb = agent(b);
  try {
    assert.equal((await f.signal(id, "overlap")).status, 200);
    const live = await f.proof();
    assert.deepEqual(
      new Set(live.events.filter((e) => e.event === "start").map((e) => e.lane)),
      new Set([first, second]),
    );
    assert.equal((await f.release(second)).status, 204);
    const br = await bb;
    assert.equal((await f.release(first)).status, 204);
    const ar = await aa;
    assert.equal(ar.name, "ocw_subagent_result");
    assert.notEqual(ar.args.claims[0].text, br.args.claims[0].text);
    assert.equal(br.args.claims[0].references[0].id, anchor);
    const { events } = await f.proof(),
      started = events.filter((e) => e.event === "start"),
      released = events.filter((e) => e.event === "release");
    assert.deepEqual(
      released.map((e) => e.lane),
      [second, first],
    );
    assert.ok(started.every((e) => e.at <= released[0].at));
    assert.ok(!JSON.stringify(events).includes("deadline"));
  } finally {
    await Promise.allSettled([f.release(first), f.release(second), aa, bb]);
  }
});
