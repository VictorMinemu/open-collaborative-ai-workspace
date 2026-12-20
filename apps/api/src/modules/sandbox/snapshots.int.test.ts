import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";

let s: SandboxStack;
const path = "report.md";
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const base = () => `/api/v1/agents/${s.scoutId}/sandbox/turns`;
async function write(contents: string[]) {
  const ev = await s.turnOf(s.sam, s.samDm);
  for (const content of contents)
    await ok(
      s.cell("/sandbox/write", { agentId: s.scoutId, eventId: ev.eventId, mode: "overwrite", path, content }),
    );
  await ok(
    s.cell("/messages", {
      agentId: s.scoutId,
      conversationId: s.samDm,
      threadRootMessageId: null,
      eventId: ev.eventId,
      text: "Done.",
      idempotencyKey: randomUUID(),
    }),
  );
  return ev.eventId as string;
}
beforeAll(async () => {
  s = await startSandboxStack();
  await s.setPolicy({ enabled: true });
}, 240000);
afterAll(async () => s?.stop());
it("keeps the first bytes of a turn for its manager, restores conditionally and audits ids and counts", async () => {
  const first = await write(["before"]);
  const second = await write(["middle", "after"]);
  const url = `${base()}/${second}`;
  const read = (endpoint: string) => ok(s.victor.request("GET", endpoint) as Promise<Res>);
  expect((await read(base() + "?path=" + path)).turns).toMatchObject([
    { eventId: second, count: 1, change: { kind: "modified", hasCopy: true } },
    { eventId: first, count: 1, change: { kind: "added" } },
  ]);
  expect((await read(base() + "?path=absent")).turns).toEqual([]);
  expect((await read(url)).changes).toMatchObject([
    { kind: "modified", path, hasCopy: true, sha256: sha("after") },
  ]);
  expect(Buffer.from((await read(url + "/file?path=" + path)).data, "base64").toString()).toBe("before");
  const restore = (expected: string) =>
    s.victor.request("POST", url + "/restore", {
      paths: [path],
      ifSha: { [path]: sha(expected) },
    }) as Promise<Res>;
  expect((await restore("middle")).status).toBe(409);
  expect(await ok(restore("after"))).toEqual({ restored: 1 });
  expect((await restore("after")).status).toBe(409);
  const { rows } = await s.su.query(
    "select metadata from app.audit_events where action='sandbox.files_restored' and result='success'",
  );
  expect(rows.map((r) => r.metadata)).toEqual([{ eventId: second, count: 1 }]);
});
it("denies every read and restore without sandbox.files, including across tenants", async () => {
  const eventId = await write(["new"]);
  for (const who of [s.sam, s.alex, s.eve]) {
    const url = base() + "/" + eventId;
    for (const route of [base(), url, url + "/file?path=" + path])
      expect((await who.request("GET", route)).status).toBe(404);
    expect(
      (await who.request("POST", url + "/restore", { paths: [path], ifSha: { [path]: sha("new") } })).status,
    ).toBe(404);
  }
});
