import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { useBackground } from "./testing-background";
import { followClient, followTerms } from "./testing-follow-ups";
import { missionClient } from "./testing-missions";
import { SANDBOX_CELL_TOKEN } from "./testing-sandbox";

const f = useBackground({ testRoutes: "off" });
const root = "/api/v1";
const agent = `${root}/background/{agentId}`;
const cell = "/agent-channel/v1";
const registry = [
  `GET ${agent}/pulse`,
  `POST ${agent}/pulse/preview`,
  `PUT ${agent}/pulse`,
  `GET ${agent}/pulse/mine`,
  `PUT ${agent}/pulse/mine`,
  `GET ${agent}/routines`,
  `POST ${agent}/routines/{templateId}`,
  `GET ${agent}/sources`,
  ...["follow-ups", "missions"].flatMap((name) => [
    `GET ${agent}/${name}`,
    `POST ${agent}/${name}`,
    `GET ${root}/${name}/{id}`,
    `PATCH ${root}/${name}/{id}`,
    `POST ${root}/${name}/{id}/decisions`,
  ]),
  `GET ${root}/bot-tasks/{id}/background`,
  `POST ${root}/bot-tasks/{id}/helpers/{helperId}/stop`,
  `GET ${root}/notices/{id}/recovery`,
  ...[
    "background/admit",
    "background/result",
    "missions/propose",
    "missions/progress",
    "subagents/launch",
    "subagents/list",
    "subagents/send",
    "subagents/stop",
    "subagents/result",
  ].map((route) => `POST ${cell}/${route}`),
];

it("mounts every reviewed caller and an actual worker for each queue, with no enrollment or enabled test clock by default", async () => {
  const { s, core } = f.get();
  const paths = s.stack.built.app.swagger().paths;
  if (!paths) throw new Error("No documented routes");
  const mounted = Object.entries(paths).flatMap(([path, ops]) =>
    Object.keys(ops ?? {}).map((method) => `${method.toUpperCase()} ${path}`),
  );
  for (const spec of registry)
    expect(
      mounted.filter((t) => t === spec),
      spec,
    ).toHaveLength(1);
  const empty = (
    await s.su.query(
      `select (select count(*) from app.pulse_enrollments)+(select count(*) from app.follow_ups)+(select count(*) from app.routine_bindings)+(select count(*) from app.missions)+(select count(*) from app.task_helpers) as rows`,
    )
  ).rows[0];
  expect(Number(empty.rows)).toBe(0);
  // The board fixture inserts one real source event. No one enrolled in a review.
  for (const q of [
    "background.review",
    "background.tick",
    "background.source",
    "background.reconcile",
    "background.helper",
  ] as const)
    expect(await core.jobs.drain(q), q).toBe(q === "background.source" ? 1 : 0);
  expect((await s.su.query("select id from app.task_helpers")).rowCount).toBe(0);
  expect(
    (await s.sam.request("POST", `${root}/test/background/${f.get().personal}/advance`, { minutes: 0 }))
      .status,
  ).toBe(404);
  expect(
    (
      await s.cell("/background/admit", {
        agentId: s.scoutId,
        connectionId: randomUUID(),
        eventId: randomUUID(),
        laneId: randomUUID(),
      })
    ).status,
  ).toBe(404);
});
it("protects reads and writes against other roles, a foreign member and an authenticated cell", async () => {
  const { s, personal, dm } = f.get();
  const base = `${root}/background/${personal}`;
  const client = followClient(s.sam, personal);
  const terms = followTerms({ kind: "date", date: "2030-01-15" });
  const follow = await client.create(terms);
  const missions = missionClient(s.sam, personal, dm);
  const mission = await missions.create();
  for (const path of [
    ...["pulse", "routines", "sources", "follow-ups", "missions"].map((kind) => `${base}/${kind}`),
    client.item(follow.id),
    missions.path(mission),
  ]) {
    const owner = await s.sam.request("GET", path);
    expect(owner.status, path).toBe(200);
    for (const other of [s.alex, s.victor, s.eve]) {
      const denied = await other.request("GET", path);
      expect(denied.status, path).toBe(404);
      expect(JSON.stringify(denied.body)).not.toContain(follow.terms.objective);
    }
    expect((await s.sam.request("GET", path, undefined, { noCookies: true })).status, path).toBe(401);
    const denied = await s.sam.request("GET", path, undefined, {
      noCookies: true,
      headers: { authorization: `Bearer ${SANDBOX_CELL_TOKEN}` },
    });
    expect(denied.status, path).toBe(401);
  }
  for (const other of [s.alex, s.victor, s.eve]) {
    expect(
      (await other.request("POST", `${base}/follow-ups`, { requestId: randomUUID(), terms })).status,
    ).toBe(404);
    expect((await missionClient(other, personal, dm).decide(mission)).status).toBe(404);
  }
  expect((await client.detail(follow.id)).status).toBe("draft");
  expect((await missions.detail(mission)).status).toBe("draft");
});
