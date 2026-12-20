import { expect, it, vi } from "vitest";
import {
  enableLinks,
  exchange,
  issueLink,
  publicBase,
  publicFixture,
  publicList,
} from "../../testing-public-files";
import { makeNote } from "../../testing-sharing";
import { ok } from "../../testing-tool-approvals";

const get = publicFixture();
it("streams a selected attachment only, bounds parallel reads, rechecks a delayed range and enforces daily and address budgets", async () => {
  const f = get(),
    storage = f.stack.built.storage;
  if (!storage?.readRange) throw new Error("Garage required");
  const { revision } = await enableLinks(f);
  const content = "Independent public review.\n".repeat(12500);
  const file = await makeNote(f.sam, "Public.txt", "", content);
  const one = await issueLink(f, file, revision);
  const two = await issueLink(f, file, revision);
  const first = (await publicList(f, one.token)).items[0]!,
    other = (await publicList(f, two.token)).items[0]!;
  const download = (itemId = first.itemId, token = one.token) =>
    exchange(f, { action: "download", itemId, token });
  const allowed = await download();
  expect(allowed.statusCode).toBe(200);
  expect(allowed.rawPayload.equals(Buffer.from(content))).toBe(true);
  expect(allowed.headers["content-type"]).toContain("application/octet-stream");
  expect(allowed.headers["content-disposition"]).toContain("attachment");
  expect(allowed.headers["x-content-type-options"]).toBe("nosniff");
  expect(allowed.headers.location).toBeUndefined();
  const unavailable = await download(other.itemId);
  expect(unavailable.statusCode).toBe(404);
  const original = storage.readRange.bind(storage);
  const started = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  let reads = 0;
  const wait = vi.spyOn(storage, "readRange").mockImplementation(async (...args) => {
    if (++reads === 2) started.resolve();
    await resume.promise;
    return original(...args);
  });
  try {
    const firstTwo = [download(), download()];
    await Promise.race([
      started.promise,
      ...firstTwo.map(async (r) => {
        await r;
        throw new Error("Read returned before its storage barrier");
      }),
    ]);
    expect((await download()).body).toBe(unavailable.body);
    await ok(f.sam.request("POST", `${publicBase}/revoke`, { linkId: one.link.linkId }));
    resume.resolve();
    for (const r of await Promise.all(firstTwo))
      expect([r.statusCode, r.body]).toEqual([404, unavailable.body]);
  } finally {
    resume.resolve();
    wait.mockRestore();
  }
  const granted = () => download(other.itemId, two.token);
  expect((await granted()).statusCode).toBe(200);
  await f.su.query("update app.public_file_streams set bytes=104857600 where link_id=$1", [two.link.linkId]);
  await f.su.query(
    `insert into app.public_file_streams(organization_id,link_id,bytes,expires_at,ended_at)
   select $1,$2,104857600,now()+interval '1 minute',now() from generate_series(1,10)`,
    [f.orgA, two.link.linkId],
  );
  expect((await granted()).statusCode).toBe(404);
  const statuses = [];
  for (let n = 0; n < 23; n++)
    statuses.push((await exchange(f, { action: "list", token: two.token })).statusCode);
  expect(statuses[0]).toBe(200);
  expect(statuses.slice(-3)).toEqual([404, 404, 404]);
  expect(
    f.logs.some(
      (line) =>
        line.includes(one.token) || line.includes(two.token) || line.includes("Independent public review."),
    ),
  ).toBe(false);
}, 120000);
