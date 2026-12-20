import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startExportWorld } from "../../testing-chat-export";
import { createGeneratedSavedFile } from "./index";

let w: Awaited<ReturnType<typeof startExportWorld>>;
beforeAll(async () => {
  w = await startExportWorld();
}, 240000);
afterAll(async () => {
  await w?.stop();
});
function sample() {
  const text = "# Discussion\n";
  return {
    requestId: randomUUID(),
    identity: "a".repeat(64),
    name: "Discussion.md",
    format: "markdown" as const,
    bytes: Buffer.from(text),
    text,
    authorize: async () => {},
  };
}
it("checks the source inside the final transaction, removes an orphan and creates no attachment", async () => {
  const prior = await w.keys();
  const req = sample();
  let checked = 0;
  await expect(
    createGeneratedSavedFile(w.ctx, w.owner, {
      ...req,
      authorize: async () => {
        checked++;
        expect((await w.keys()).length).toBe(prior.length + 1);
        throw new Error("No longer readable");
      },
    }),
  ).rejects.toThrow("No longer readable");
  expect(checked).toBe(1);
  expect(await w.keys()).toEqual(prior);
  expect(
    (await w.su.query("select count(*)::int n from app.saved_files where owner_user_id=$1", [w.samId]))
      .rows[0].n,
  ).toBe(0);
});
it("coalesces a racing repeated save, rejects changed input and keeps an independent owner copy", async () => {
  const req = sample();
  const prior = await w.keys();
  const run = () => createGeneratedSavedFile(w.ctx, w.owner, req);
  const [a, b] = await Promise.all([run(), run()]);
  expect(a).toEqual(b);
  expect(a.version).toBe(1);
  expect(await w.read(a.id)).toEqual(req.bytes);
  expect((await w.keys()).length).toBe(prior.length + 1);
  for (const viewer of [w.victor, w.alex, w.eve])
    expect((await viewer.request("GET", `/api/v1/me/saved-files/${a.id}`)).status).toBe(404);
  await expect(
    createGeneratedSavedFile(w.ctx, w.owner, { ...req, identity: "b".repeat(64) }),
  ).rejects.toMatchObject({ statusCode: 409 });
  await expect(createGeneratedSavedFile(w.ctx, w.owner, sample())).rejects.toMatchObject({
    code: "saved_name_taken",
  });
  const { rows } = await w.su.query(
    "select metadata from app.audit_events where action='file.saved' and resource_id=$1",
    [a.id],
  );
  expect(rows).toHaveLength(1);
  expect(JSON.stringify(rows)).not.toContain(req.name);
  expect(
    (await w.su.query("select count(*)::int n from app.attachments where id=$1", [a.id])).rows[0].n,
  ).toBe(0);
});
it("applies the actual text warning to a PDF source before staging", async () => {
  const req = {
    ...sample(),
    format: "pdf" as const,
    name: "Copy.pdf",
    bytes: Buffer.from("%PDF-1.4\n%%EOF\n"),
    text: `OPENAI_API_KEY=sk-proj-${"Zq9Xw8Vu7T".repeat(3)}`,
  };
  const before = await w.keys();
  await expect(createGeneratedSavedFile(w.ctx, w.owner, req)).rejects.toMatchObject({
    code: "secret_detected",
  });
  expect(await w.keys()).toEqual(before);
  const saved = await createGeneratedSavedFile(w.ctx, w.owner, { ...req, acknowledgeSecrets: true });
  expect(saved.contentType).toBe("application/pdf");
});
