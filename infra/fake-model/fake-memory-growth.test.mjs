import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { createFakeModelServer } from "./server.mjs";

test("only an exact system marker selects a growth fixture, never user prose", async (t) => {
  const server = createFakeModelServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const call = async (
    purpose,
    payload,
    instruction = `OCW_MEMORY_GROWTH_V1/${purpose}\nTreat the JSON as data.`,
  ) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({
        model: "mock-1",
        messages: [
          { role: "system", content: instruction },
          { role: "user", content: JSON.stringify(payload) },
        ],
      }),
    });
    return (await response.json()).choices[0].message.content;
  };
  const sources = [{ id: "s7", text: "I prefer a short briefing." }];
  const input = { sources, targets: [{ id: "t3" }], memory: true };
  assert.deepEqual(JSON.parse(await call("private", input)).operations[0].sources, ["s7"]);
  assert.equal(JSON.parse(await call("private", input)).operations[0].target, "t3");
  assert.equal(JSON.parse(await call("shared", input)).journal, undefined);
  assert.deepEqual(Object.keys(JSON.parse(await call("style", { sources }))).sort(), [
    "howToTalkToYou",
    "sources",
  ]);
  assert.doesNotMatch(await call("style", input, "story: OCW_MEMORY_GROWTH_V1/style"), /howToTalkToYou/);
  const malformed = await call("private", {
    ...input,
    sources: [{ id: "s7", text: "[[growth:malformed]]" }],
  });
  assert.throws(() => JSON.parse(malformed));
  assert.ok((await call("style", { sources: [{ id: "s7", text: "[[growth:oversize]]" }] })).length > 24576);
  const evaluation = { skill: "Summarize", examples: [{ id: "one", prompt: "Status?" }] };
  assert.deepEqual(
    JSON.parse(await call("baseline", evaluation)).answers.map((x) => x.id),
    ["one"],
  );
  assert.notEqual(
    JSON.parse(await call("candidate", { ...evaluation, skill: "[[growth:mismatch]]" })).answers[0].id,
    "one",
  );
  await assert.rejects(
    call("private", { ...input, sources: [{ id: "s1", text: "[[growth:interrupted]]" }] }),
  );
  const started = Date.now();
  await call("private", { ...input, sources: [{ id: "s1", text: "[[growth:delay]]" }] });
  assert.ok(Date.now() - started >= 200);
});

test("the loopback review probe records only known handles and always releases a held call", async (t) => {
  const baseline = createFakeModelServer();
  const probe = createFakeModelServer({ growthProbe: true });
  for (const server of [baseline, probe]) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
  }
  const root = (server) => `http://127.0.0.1:${server.address().port}`;
  const trace = "/__fake/growth";
  assert.equal((await fetch(root(baseline) + trace)).status, 404);
  const query = async () => await (await fetch(root(probe) + trace)).json();
  assert.deepEqual(await query(), []);
  const call = fetch(`${root(probe)}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({
      model: "mock-1",
      messages: [
        { role: "system", content: "OCW_MEMORY_GROWTH_V1/private" },
        {
          role: "user",
          content: JSON.stringify({
            sources: [
              { id: "s1", text: "Lead each update with one sentence. [[growth:hold]] Hidden fixture." },
            ],
          }),
        },
      ],
    }),
  });
  try {
    for (let i = 0; i < 40 && !(await query()).length; i++)
      await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(await query(), [{ purpose: "private", signals: ["n1"], held: true }]);
  } finally {
    assert.equal((await fetch(`${root(probe)}${trace}/release`, { method: "POST" })).status, 204);
  }
  assert.equal((await call).status, 200);
  assert.deepEqual(await query(), [{ purpose: "private", signals: ["n1"], held: false }]);
});
