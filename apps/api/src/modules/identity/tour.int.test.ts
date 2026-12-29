import { MeResponse } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";

/**
 * 35-01 (D-11, POS-07): the guided tour's per-person state, two nullable columns on the person's own
 * `app.person_preferences` row (one per person × organization). Set with `PUT /api/v1/me/tour`, returned on
 * `GET /api/v1/me` as `tour: { state, at }`, null until the person finishes or skips the tour. Owner-only (the
 * RESTRICTIVE owner backstop) and per organization (the tenant policy); never audited (35-RESEARCH A4).
 */

const ADMIN = {
  name: "Víctor Ruiz",
  email: "victor@example.test",
  password: "correct-horse-battery",
  orgName: "Autofy Labs",
};

let stack: TestStack;
let su: pg.Client;
let orgId: string;
let admin: TestClient;
let sam: TestClient;
let samId: string;
let ana: TestClient;
let anaId: string;

// biome-ignore lint/suspicious/noExplicitAny: test helper returns loosely typed JSON bodies
const body = (r: { body: unknown }) => r.body as any;

const invite = async (email: string, name: string) => {
  const inv = await admin.request("POST", "/api/v1/invitations", { email, role: "standard" });
  expect(inv.status).toBe(200);
  const client = new TestClient(stack.baseUrl);
  const accepted = await client.request("POST", `/api/v1/invitations/${body(inv).id}/accept`, {
    name,
    password: "another-long-password",
  });
  expect(accepted.status).toBe(200);
  return { client, id: body(accepted).user.id as string };
};

const tourRows = async (userId: string) =>
  (
    await su.query(
      "select organization_id, tour_state, tour_at from app.person_preferences where user_id = $1 order by organization_id",
      [userId],
    )
  ).rows as Array<{ organization_id: string; tour_state: string | null; tour_at: Date | null }>;

beforeAll(async () => {
  stack = await startTestStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  admin = new TestClient(stack.baseUrl);
  const setup = await admin.request("POST", "/api/v1/setup", { token: TEST_SETUP_TOKEN, ...ADMIN });
  expect(setup.status).toBe(200);
  orgId = body(setup).organization.id;
  ({ client: sam, id: samId } = await invite("sam@example.test", "Sam Lee"));
  ({ client: ana, id: anaId } = await invite("ana@example.test", "Ana Gil"));
});

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("the person's guided tour state (35-01, D-11)", () => {
  it("tracer: null on /me until set; PUT stores it on the owner's row and /me returns it; the last write wins", async () => {
    const before = await sam.request("GET", "/api/v1/me");
    expect(before.status).toBe(200);
    expect(body(before).tour).toBeNull();

    const done = await sam.request("PUT", "/api/v1/me/tour", { state: "done" });
    expect(done.status).toBe(200);
    expect(MeResponse.safeParse(body(done)).success).toBe(true);
    expect(body(done)).toMatchObject({ user: { id: samId }, organization: { id: orgId } });
    expect(body(done).tour.state).toBe("done");
    expect(new Date(body(done).tour.at).toISOString()).toBe(body(done).tour.at);
    expect(body(done).personalAgents).toBeDefined();

    const again = await sam.request("GET", "/api/v1/me");
    expect(body(again).tour).toEqual(body(done).tour);

    const skipped = await sam.request("PUT", "/api/v1/me/tour", { state: "skipped" });
    expect(skipped.status).toBe(200);
    expect(body(skipped).tour.state).toBe("skipped");
    expect(Date.parse(body(skipped).tour.at)).toBeGreaterThanOrEqual(Date.parse(body(done).tour.at));
    expect(body(await sam.request("GET", "/api/v1/me")).tour).toEqual(body(skipped).tour);

    const rows = await tourRows(samId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ organization_id: orgId, tour_state: "skipped" });
  });

  it("refuses any other body with 400 invalid_tour_state and stores nothing", async () => {
    for (const payload of [{ state: "later" }, {}, { state: "done", extra: 1 }]) {
      const res = await ana.request("PUT", "/api/v1/me/tour", payload);
      expect(res.status, JSON.stringify(payload)).toBe(400);
      expect(body(res).error.code, JSON.stringify(payload)).toBe("invalid_tour_state");
    }
    expect(await tourRows(anaId)).toEqual([]);
    expect(body(await ana.request("GET", "/api/v1/me")).tour).toBeNull();
  });
});
