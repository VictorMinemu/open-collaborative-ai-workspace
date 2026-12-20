import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { ownerPath } from "../../testing-external-mcp";
import { linkFixture } from "../../testing-mcp-links";

const setup = linkFixture();
it("requires a fresh confirmation of an exact nonempty subset and refuses a later expansion", async () => {
  const { prepare, consent, f, read, revoke } = setup();
  const body = await prepare();
  const path = `${ownerPath}/consent`;
  expect((await f.sam.request("POST", path, body)).status).toBe(403);
  expect((await f.sam.request("POST", path, { ...body, scopes: [] })).status).toBe(400);
  expect((await consent({ ...body, scopes: ["chat:post"] })).status).toBe(409);
  expect((await consent({ ...body, resources: [{ kind: "conversation", id: randomUUID() }] })).status).toBe(
    409,
  );
  expect((await consent({ ...body, generation: 2 })).status).toBe(409);
  expect((await consent({ ...body, expiresAt: new Date(Date.now() - 1000).toISOString() })).status).toBe(409);
  expect((await consent(body)).status).toBe(200);
  expect((await consent(body)).status).toBe(409);
  const view = await read();
  expect(view.pending).toBeNull();
  expect(view.grants).toMatchObject([
    { clientId: body.clientId, scopes: body.scopes, resources: [], expiresAt: body.expiresAt },
  ]);
  expect((await read(f.victor)).grants).toHaveLength(0);
  expect((await revoke(view.grants[0]!.id)).status).toBe(200);
});
it("admits exactly one tenant for the same verified issuer, resource, subject and client", async () => {
  const { f, server, enableOther, prepare, consent, read } = setup();
  expect((await enableOther()).status).toBe(200);
  const a = await prepare(f.luis, server.other),
    b = await prepare(f.eve, server.other);
  const results = await Promise.all([consent(a, f.luis), consent(b, f.eve)]);
  expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  expect((await read(f.luis)).grants.length + (await read(f.eve)).grants.length).toBe(1);
});

it("retires an expired link before a fresh consent, while preserving the old evidence", async () => {
  const { f, read, consent, prepare } = setup();
  const viewer = f.marta;
  expect((await consent(await prepare())).status).toBe(200);
  const candidate = await prepare(viewer);
  const prior = (await read()).grants[0]!;
  // The live member still owns this issuer tuple and cannot be displaced.
  expect((await consent(candidate, viewer)).status).toBe(409);
  await f.su.query(
    "update app.mcp_user_consents set cutoff=clock_timestamp()-interval '1 minute',expires_at=clock_timestamp()-interval '1 second' where link_id=$1",
    [prior.id],
  );
  expect((await read()).grants).toEqual([]);
  expect((await consent(await prepare(viewer), viewer)).status).toBe(200);
  const next = (await read(viewer)).grants[0]!;
  expect(next.id).not.toBe(prior.id);
  const retired = await f.su.query(
    "select l.revoked_at is not null as retired,c.revoked_at is not null as ended,c.revision from app.mcp_subject_links l join app.mcp_user_consents c on c.link_id=l.id where l.id=$1",
    [prior.id],
  );
  expect(retired.rows).toEqual([{ retired: true, ended: true, revision: 2 }]);
});
