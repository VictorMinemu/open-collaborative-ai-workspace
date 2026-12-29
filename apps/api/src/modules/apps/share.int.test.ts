import { randomUUID } from "node:crypto";
import { type AppChangedEvent, EphemeralTypes } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { eventually } from "../../testing-device";
import { fails, type Json, ok, type SkillsStack, startSkillsStack } from "../../testing-skills";

/**
 * Sharing mini apps (ADR-0173, plan 36-02) on real PostgreSQL. Ana owns the apps and belongs to Sales; Mia is in Sales
 * too; Lia leads it; Sam administers the company; Leo administers another one.
 */

let s: SkillsStack;
beforeAll(async () => {
  s = await startSkillsStack();
}, 180_000);
afterAll(async () => {
  await s?.stop();
});

const collection = (key: string, more: Json = {}) => ({
  key,
  label: key,
  fields: [{ key: "title", label: "Title", type: "text" }],
  ...more,
});
const make = async (as: TestClient, collections: Json[] = [collection("notes")], name = "Tracker") =>
  (
    await ok(
      as.request("POST", "/api/v1/apps", {
        name,
        description: "What to fix",
        html: "<h1>Hi</h1>",
        collections,
      }),
    )
  ).appId as string;
const at = (id: string, rest = "") => `/api/v1/apps/${id}${rest}`;
const share = (as: TestClient, id: string, ...shares: Json[]) =>
  as.request("POST", at(id, "/shares"), { shares });
const unshare = (as: TestClient, id: string, target: Json) =>
  as.request("POST", at(id, "/shares/remove"), target);
const shares = (as: TestClient, id: string) => ok(as.request("GET", at(id, "/shares")));
const role = async (as: TestClient, id: string) => {
  const r = await as.request("GET", at(id));
  return r.status === 200 ? ((r.body as Json).app.role as string) : r.status;
};
const add = (as: TestClient, id: string, key = "notes") =>
  as.request("POST", at(id, "/rows"), { collection: key, values: { title: "x" } });
const waiting = async (as: TestClient) =>
  ((await ok(as.request("GET", "/api/v1/approvals?role=decider&status=pending"))).items as Json[]).filter(
    (i) => i.kind === "app.company",
  );

describe("sharing with people and teams", () => {
  it("gives a person access at once, changes it and takes it back", async () => {
    const id = await make(s.ana);
    expect(await role(s.mia, id)).toBe(404);
    await ok(share(s.ana, id, { kind: "person", id: s.miaId, role: "view" }));
    expect(await role(s.mia, id)).toBe("view");
    await fails(add(s.mia, id), 403, "app_read_only");
    await ok(share(s.ana, id, { kind: "person", id: s.miaId, role: "use" }));
    await ok(add(s.mia, id));

    const seen = await shares(s.ana, id);
    expect(seen).toMatchObject({ canShare: true, companyNow: false, canTransfer: true });
    expect(seen.shares).toEqual([
      expect.objectContaining({ kind: "person", id: s.miaId, role: "use", waiting: false }),
    ]);
    expect(seen.teams).toEqual([expect.objectContaining({ id: s.sales })]);
    const { apps } = await ok(s.ana.request("GET", "/api/v1/apps"));
    expect(apps.find((a: Json) => a.id === id).reach).toBe("people");

    await ok(unshare(s.ana, id, { kind: "person", id: s.miaId }));
    expect(await role(s.mia, id)).toBe(404);
  });

  it("lets only its owner share, with members and with teams they belong to", async () => {
    const id = await make(s.ana);
    await ok(share(s.ana, id, { kind: "person", id: s.miaId, role: "edit" }));
    await fails(share(s.mia, id, { kind: "person", id: s.liaId, role: "use" }), 403);
    await fails(s.mia.request("GET", at(id, "/shares")), 403);
    await fails(share(s.lia, id, { kind: "person", id: s.liaId, role: "use" }), 404);
    await fails(share(s.ana, id, { kind: "person", id: s.leoId, role: "use" }), 422);
    await fails(share(s.ana, id, { kind: "person", id: s.anaId, role: "use" }), 422);
    await fails(share(s.ana, id, { kind: "team", id: s.finance, role: "use" }), 422);
    await fails(share(s.leo, id, { kind: "person", id: s.leoId, role: "use" }), 404);
    // An administrator cannot give themselves an app nobody offered.
    await fails(share(s.sam, id, { kind: "person", id: s.samId, role: "use" }), 403);
    await fails(share(s.sam, id, { kind: "company", role: "use" }), 403);
    expect(await role(s.sam, id)).toBe(404);
  });

  it("reaches the team and the teams below it, and everybody sees who has the app", async () => {
    const id = await make(s.ana);
    await ok(share(s.ana, id, { kind: "team", id: s.sales, role: "use" }));
    expect(await role(s.mia, id)).toBe("use");
    const { people } = await ok(s.mia.request("GET", at(id, "/people")));
    expect(people.map((p: Json) => p.id).sort()).toEqual([s.anaId, s.miaId, s.liaId].sort());
    await fails(s.leo.request("GET", at(id, "/people")), 404);
  });
});

describe("sharing with the whole company", () => {
  it("waits for one administrator, who sees what it is", async () => {
    const id = await make(s.ana, [collection("notes"), collection("reviews", { sees: "author" })], "Fleet");
    await ok(share(s.ana, id, { kind: "company", role: "use" }));
    await ok(share(s.ana, id, { kind: "company", role: "use" }));
    expect((await shares(s.ana, id)).shares).toEqual([
      expect.objectContaining({ kind: "company", role: "use", waiting: true }),
    ]);
    expect(await role(s.mia, id)).toBe(404);
    expect(await waiting(s.mia)).toEqual([]);

    const mine = (await waiting(s.sam)).filter((i) => i.headline?.title.includes("Fleet"));
    expect(mine).toHaveLength(1);
    const detail = await ok(s.sam.request("GET", `/api/v1/approvals/${mine[0]!.id}`));
    expect(JSON.stringify(detail.view)).toContain("What to fix");
    expect(JSON.stringify(detail.view)).toContain("reviews");
    await ok(
      s.sam.request("POST", `/api/v1/approvals/${mine[0]!.id}/decision`, {
        outcome: "approved",
        actionHash: detail.actionHash,
      }),
    );
    expect(await role(s.mia, id)).toBe("use");
    expect((await shares(s.ana, id)).shares).toEqual([
      expect.objectContaining({ kind: "company", role: "use", waiting: false }),
    ]);
  });

  it("is refused, withdrawn, or gone with the app, and can be asked again", async () => {
    const id = await make(s.ana, undefined, "Refused");
    const asked = async () =>
      (await waiting(s.sam)).filter((i) => i.headline?.title.includes("Refused")) as Json[];
    await ok(share(s.ana, id, { kind: "company", role: "view" }));
    const [first] = await asked();
    await ok(
      s.sam.request("POST", `/api/v1/approvals/${first!.id}/decision`, {
        outcome: "denied",
        actionHash: first!.actionHash,
      }),
    );
    expect((await shares(s.ana, id)).shares).toEqual([]);

    await ok(share(s.ana, id, { kind: "company", role: "view" }));
    expect(await asked()).toHaveLength(1);
    // Another right replaces the question.
    await ok(share(s.ana, id, { kind: "company", role: "use" }));
    expect(await asked()).toHaveLength(1);
    await ok(unshare(s.ana, id, { kind: "company" }));
    expect(await asked()).toHaveLength(0);

    await ok(share(s.ana, id, { kind: "company", role: "use" }));
    await ok(s.ana.request("POST", at(id, "/delete"), {}));
    expect(await asked()).toHaveLength(0);
    expect(await role(s.mia, id)).toBe(404);
  });

  it("is at once for an administrator who owns the app, and never lets everybody edit", async () => {
    const id = await make(s.sam);
    expect(await shares(s.sam, id)).toMatchObject({ companyNow: true });
    await fails(share(s.sam, id, { kind: "company", role: "edit" }), 400);
    await ok(share(s.sam, id, { kind: "company", role: "use" }));
    expect(await role(s.mia, id)).toBe("use");
    expect(await role(s.leo, id)).toBe(404);
  });
});

describe("a new owner", () => {
  it("is chosen by the owner among those who have the app", async () => {
    const id = await make(s.ana);
    await fails(s.ana.request("POST", at(id, "/transfer"), { userId: s.miaId }), 422);
    await ok(share(s.ana, id, { kind: "person", id: s.miaId, role: "view" }));
    await fails(s.mia.request("POST", at(id, "/transfer"), { userId: s.miaId }), 403);
    await fails(s.sam.request("POST", at(id, "/transfer"), { userId: s.miaId }), 403);
    await ok(s.ana.request("POST", at(id, "/transfer"), { userId: s.miaId }));
    expect(await role(s.mia, id)).toBe("owner");
    expect(await role(s.ana, id)).toBe("edit");
    const { rows } = await s.su.query("select outside_source,outside_data from app.apps where id=$1", [id]);
    expect(rows[0]).toEqual({ outside_source: true, outside_data: true });
  });

  it("is chosen by an administrator once the owner has left", async () => {
    const id = await make(s.lia);
    await ok(share(s.lia, id, { kind: "person", id: s.miaId, role: "use" }));
    await s.su.query("update app.org_members set deactivated_at=now() where user_id=$1", [s.liaId]);
    try {
      const { apps } = await ok(s.sam.request("GET", "/api/v1/apps"));
      expect(apps.find((a: Json) => a.id === id)).toMatchObject({ ownerLeft: true, role: null });
      expect(await shares(s.sam, id)).toMatchObject({ canShare: false, canTransfer: true });
      await ok(s.sam.request("POST", at(id, "/transfer"), { userId: s.miaId }));
      expect(await role(s.mia, id)).toBe("owner");
    } finally {
      await s.su.query("update app.org_members set deactivated_at=null where user_id=$1", [s.liaId]);
    }
  });
});

describe("live changes", () => {
  const listen = async (topic: string) => {
    const heard: AppChangedEvent[] = [];
    const stop = await s.stack.built.core.realtime.listen(topic, (frame) => {
      if (frame.op === "eph" && frame.type === EphemeralTypes.appChanged)
        heard.push(frame.data as AppChangedEvent);
    });
    return { heard, stop };
  };
  const auth = (organizationId: string, userId: string) =>
    ({ organizationId, userId, sessionId: randomUUID() }) as never;

  it("tells everybody about shared rows, and only their readers about private ones", async () => {
    const id = await make(s.ana, [
      collection("notes"),
      collection("reviews", { sees: "author_and_editors", changes: "author_and_editors" }),
    ]);
    await ok(
      share(
        s.ana,
        id,
        { kind: "person", id: s.miaId, role: "use" },
        { kind: "person", id: s.liaId, role: "use" },
      ),
    );
    const app = await listen(`app:${id}`);
    const ana = await listen(`user:${s.anaId}`);
    const lia = await listen(`user:${s.liaId}`);
    try {
      await ok(add(s.mia, id, "notes"));
      await eventually(async () => app.heard.some((e) => e.collections.includes("notes")) || undefined);
      await ok(add(s.mia, id, "reviews"));
      await eventually(async () => ana.heard.some((e) => e.collections.includes("reviews")) || undefined);
      expect(JSON.stringify([app.heard, lia.heard])).not.toContain("reviews");
      expect(JSON.stringify(app.heard)).not.toContain(s.miaId);
    } finally {
      await Promise.all([app.stop(), ana.stop(), lia.stop()]);
    }
  });

  it("lets only those who have the app listen, and stops them when they lose it", async () => {
    const id = await make(s.ana);
    const { realtime } = s.stack.built.core;
    const may = (org: string, user: string) => realtime.authorizeTopic(auth(org, user), `app:${id}`);
    expect(await may(s.orgA, s.miaId)).toBe(false);
    await ok(share(s.ana, id, { kind: "person", id: s.miaId, role: "view" }));
    expect(await may(s.orgA, s.miaId)).toBe(true);
    expect(await may(s.orgB, s.leoId)).toBe(false);
    const dropped: string[] = [];
    const stop = await realtime.onSubscriptionInvalidation((e) => dropped.push(...(e.topics ?? [])));
    try {
      await ok(unshare(s.ana, id, { kind: "person", id: s.miaId }));
      await eventually(async () => dropped.includes(`app:${id}`) || undefined);
      expect(await may(s.orgA, s.miaId)).toBe(false);
    } finally {
      await stop();
    }
  });
});
