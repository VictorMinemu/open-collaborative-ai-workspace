import { randomUUID } from "node:crypto";
import { CoordinationCase } from "@ocw/contracts";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { ok, type Res } from "../../testing-sandbox";
import { createPermissionService } from "../organization";
import { prepareIncoming } from "./preparation";

const fixture = useBackground();
const path = "/api/v1/preparation";

it("prepares private requests offline, ignoring notices, retries and concurrent deliveries beyond quota", async () => {
  const { s, core, personal } = fixture.get();
  const read = (who: typeof s.sam) => ok(who.request("GET", path) as Promise<Res>);
  const post = (body: unknown) => s.sam.request("POST", path, body) as Promise<Res>;
  const start = { enabled: true, requestId: randomUUID(), agentId: personal };
  const create = async (kind = "request", requestId = randomUUID()) =>
    CoordinationCase.parse(
      await ok(
        s.victor.request("POST", "/api/v1/coordination", {
          requestId,
          recipientId: s.samId,
          subject: "Check delivery",
          kind,
          dueAt: null,
        }) as Promise<Res>,
        201,
      ),
    );
  await create();
  expect((await s.eve.request("POST", path, start)).status).toBe(404);
  await ok(post(start));
  await create("notice");
  const key = randomUUID();
  const [item] = await Promise.all([create("request", key), create("request", key)]);
  await core.jobs.drain("background.source");
  expect((await read(s.sam)).briefs).toMatchObject([{ caseId: item.id, version: 1 }]);
  const pending = await Promise.all([create(), create(), create()]);
  // Reconstruct the worker permissions after consent. Parallel workers and replay
  // must use the persisted quota, including a delivery we already processed.
  await Promise.all(
    [item, ...pending, ...pending].map((c) =>
      prepareIncoming(
        { core, perms: createPermissionService(core) },
        { organizationId: s.orgA, recipientId: s.samId, caseId: c.id, kind: "coordination" },
      ),
    ),
  );
  await core.jobs.drain("background.source");
  expect((await read(s.sam)).remaining).toBe(0);
  expect((await ok(post(start))).briefs).toHaveLength(3);
  for (const other of [s.victor, s.alex, s.eve]) expect((await read(other)).briefs).toEqual([]);
  await ok(
    s.sam.request("POST", `/api/v1/coordination/${item.id}`, {
      action: "accept",
      version: 1,
      note: "",
    }) as Promise<Res>,
  );
  expect((await read(s.sam)).briefs).toHaveLength(2);
  await ok(post({ enabled: false }));
  expect(await read(s.sam)).toMatchObject({ active: false, briefs: [] });
  expect((await post(start)).status).toBe(409);
});

it("rechecks authority and deadlines at delivery, including queued work after stop", async () => {
  const { s, core, personal } = fixture.get();
  const post = (body: unknown) => s.sam.request("POST", path, body) as Promise<Res>;
  const start = () => ok(post({ enabled: true, requestId: randomUUID(), agentId: personal }));
  const create = async () =>
    CoordinationCase.parse(
      await ok(
        s.victor.request("POST", "/api/v1/coordination", {
          requestId: randomUUID(),
          recipientId: s.samId,
          subject: "Delivery",
          kind: "request",
          dueAt: new Date(Date.now() + 86400000).toISOString(),
        }) as Promise<Res>,
        201,
      ),
    );
  const read = () => ok(s.sam.request("GET", path) as Promise<Res>);
  await start();
  const accepted = await create();
  await ok(
    s.sam.request("POST", `/api/v1/coordination/${accepted.id}`, {
      action: "accept",
      version: 1,
    }) as Promise<Res>,
  );
  const overlap = await create();
  await core.jobs.drain("background.source");
  expect(await read()).toMatchObject({ remaining: 2, briefs: [{ caseId: overlap.id, deadline: "overlap" }] });
  await create();
  await ok(post({ enabled: false }));
  await start();
  await core.jobs.drain("background.source");
  expect(await read()).toMatchObject({ remaining: 3, briefs: [] });
  await create();
  await s.su.query(
    "update app.preparation_grants set started_at=now()-interval '31 minutes', expires_at=now()-interval '1 minute' where owner_user_id=$1 and revoked_at is null",
    [s.samId],
  );
  await core.jobs.drain("background.source");
  expect(await read()).toMatchObject({ active: false, briefs: [] });
  await start();
  await create();
  const rule = randomUUID();
  await s.su.query(
    "insert into app.permission_rules (id,organization_id,subject_kind,subject_id,permission,effect) values ($1,$2,'user',$3,'channel.post','deny')",
    [rule, s.orgA, s.samId],
  );
  try {
    await core.jobs.drain("background.source");
    expect((await s.sam.request("GET", path)).status).toBe(403);
    expect(
      (
        await s.su.query(
          "select id from app.preparation_grants where owner_user_id=$1 and revoked_at is null",
          [s.samId],
        )
      ).rowCount,
    ).toBe(0);
    await ok(post({ enabled: false }));
  } finally {
    await s.su.query("delete from app.permission_rules where id=$1", [rule]);
  }
  expect(await read()).toMatchObject({ active: false, briefs: [] });
});
