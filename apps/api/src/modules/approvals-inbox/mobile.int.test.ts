import { randomUUID } from "node:crypto";
import { InboxList, NOTICE_LIMITS, Notice, NoticeList } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { mobileUser } from "../../testing-native-notices";
import { type SandboxStack, startSandboxStack } from "../../testing-sandbox";

let w: SandboxStack;
beforeAll(async () => {
  w = await startSandboxStack();
}, 180_000);
afterAll(async () => {
  await w?.stop();
});
const inbox = "/api/v1/approvals-inbox";
const path = "/api/v1/me/notices";

async function mobile(name: string) {
  const client = await mobileUser(w.stack.baseUrl, name);
  const token = await client.token();
  const auth = { noCookies: true, headers: { "x-ocw-client": "mobile", authorization: "Bearer " + token } };
  const read = (url: string) => client.request("GET", url, undefined, auth);
  const list = async (query = "") => {
    const res = await read(path + query);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("no-store");
    return NoticeList.parse(res.body);
  };
  const change = (id: string, body: object) => client.request("PATCH", path + "/" + id, body, auth);
  return { client, read, list, change };
}

async function populate(organizationId: string, userId: string, count: number) {
  const { core } = w.stack.built;
  return core.db.withTenant({ organizationId, userId }, async (tx) => {
    const ids = new Set<string>();
    for (let i = 0; i < count; i++) {
      const n = await core.notices!.write(tx, {
        kind: "reminder",
        userId,
        title: "Review",
        body: randomUUID(),
      });
      if (!n) throw new Error("Expected the member's notice.");
      ids.add(n.id);
    }
    return ids;
  });
}

it("keeps the current mobile projection out of HTTP caches and the push registry optional", async () => {
  const phone = await mobile("sam");
  const res = await phone.read(inbox);
  expect(res.status).toBe(200);
  expect(InboxList.parse(res.body)).toEqual({ items: [], byConversation: {}, total: 0 });
  expect(res.headers.get("cache-control")).toContain("no-store");
});

it("paginates, reopens and changes only the current member's notices without registering a device", async () => {
  const sam = await mobile("sam");
  const eve = await mobile("eve");
  const size = NOTICE_LIMITS.pageSize;
  const mine = await populate(w.orgA, w.samId, size + 2);
  const theirs = await populate(w.orgB, w.eveId, 2);
  const [a, b] = await Promise.all([sam.list(), eve.list()]);
  expect(a.items).toHaveLength(size);
  expect(new Set(b.items.map((n) => n.id))).toEqual(theirs);
  expect(b.nextCursor).toBeNull();
  if (!a.nextCursor) throw new Error("Expected a second page.");
  const next = "?tab=open&cursor=" + encodeURIComponent(a.nextCursor);
  const page = await sam.list(next);
  expect(page.items).toHaveLength(2);
  expect(new Set([...a.items, ...page.items].map((n) => n.id))).toEqual(mine);
  expect(page.nextCursor).toBeNull();
  expect((await sam.read(path + next.replace("open", "done"))).status).toBe(400);
  expect((await sam.read(path + "?cursor=invalid")).status).toBe(400);
  expect((await eve.list(next)).items.every((row) => theirs.has(row.id))).toBe(true);
  const current = a.items[0]!.id;
  const detail = path + "/" + current;
  expect((await sam.read(detail)).status).toBe(200);
  expect((await eve.read(detail)).status).toBe(404);
  expect((await eve.change(current, { state: "seen" })).status).toBe(404);
  expect((await sam.read(path + "/" + b.items[0]!.id)).status).toBe(404);
  for (const state of ["seen", "snoozed", "open", "done"] as const) {
    const update =
      state === "snoozed" ? { state, snoozedUntil: new Date(Date.now() + 3600000).toISOString() } : { state };
    const result = await sam.change(current, update);
    expect(result.status).toBe(200);
    expect(Notice.parse(result.body)).toMatchObject({ id: current, state });
    expect(Notice.parse((await sam.read(detail)).body)).toMatchObject({ id: current, state });
    const tab = state === "seen" ? "open" : state;
    expect((await sam.list("?tab=" + tab)).items.some((row) => row.id === current)).toBe(true);
  }
  const { rows } = await w.su.query("select count(*)::int as n from app.native_deliveries");
  expect(rows).toEqual([{ n: 0 }]);
  expect(
    (await sam.client.request("POST", "/api/auth/sign-out", {}, { headers: { "x-ocw-client": "mobile" } }))
      .status,
  ).toBe(200);
  for (const url of [inbox, path, detail, path + next]) expect((await sam.read(url)).status).toBe(401);
  expect((await sam.change(current, { state: "open" })).status).toBe(401);
  expect(new Set((await eve.list()).items.map((row) => row.id))).toEqual(theirs);
});
