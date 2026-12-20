import { createHash, randomBytes } from "node:crypto";
import { signInReplaceAction } from "@ocw/contracts";
import { expect, it } from "vitest";
import { getProfiles, profilePath, saveProfile } from "../../testing-profiles";
import { privateProof } from "../../testing-vault";
import {
  approvedAccount,
  browserPassword,
  heldFixture,
  operationProof,
  privatePath,
  privateStack,
  proceed,
} from "./private-testing";

const enrollment = randomBytes(20).toString("hex");
const setup = privateStack({
  OCW_SIGNIN_FIXTURE_FACTOR: createHash("sha256").update(enrollment).digest("hex"),
});

it("requires independent confirmation for the test application factor, once in the active tab", async () => {
  const l = setup(),
    { s } = l;
  const id = await saveProfile(
    s.sam,
    { ...approvedAccount(), factor: { kind: "fixture_totp", enrollment } },
    browserPassword,
  );
  const list = await getProfiles(s.sam);
  expect(JSON.stringify(list).includes(enrollment)).toBe(false);
  expect(list.items[0]).toMatchObject({ factorEnabled: true });
  const { operation, socket } = await heldFixture(l, id);
  try {
    expect((await proceed(l, operation)).body).toEqual({ status: "factor" });
    expect((await s.sam.request("POST", `${privatePath}/return`, operation)).status).toBe(409);
    const path = `${privatePath}/factor`;
    const opts = await operationProof(l, operation, "factor");
    const { TOTP, Secret } = await import("otpauth");
    // Avoid crossing a time-step boundary between the two simultaneous HTTP requests.
    const remaining = 30000 - (Date.now() % 30000);
    if (remaining < 2000) await new Promise((resolve) => setTimeout(resolve, remaining + 20));
    const answer = new TOTP({ secret: Secret.fromHex(enrollment), digits: 8 }).generate();
    const input = { operation, answer };
    expect((await s.sam.request("POST", path, input)).status).toBe(403);
    expect((await s.alex.request("POST", path, input, opts)).status).toBe(403);
    const replies = await Promise.all([
      s.sam.request("POST", path, input, opts),
      s.sam.request("POST", path, input, opts),
    ]);
    expect(replies.filter((r) => r.status === 200).map((r) => r.body)).toEqual([{ status: "ready" }]);
    expect((await s.sam.request("POST", `${privatePath}/return`, operation)).body).toEqual({
      status: "complete",
    });
    const leak = await s.su.query(
      "select count(*)::int n from app.stream_events where payload::text like '%'||$1||'%'",
      [enrollment],
    );
    expect(leak.rows[0].n).toBe(0);
  } finally {
    socket.close();
  }
});

it("removes the enrollment only after an explicit revision-bound replacement and refuses substitution", async () => {
  const { s } = setup();
  const input = { ...approvedAccount(), factor: { kind: "fixture_totp" as const, enrollment } };
  const id = await saveProfile(s.sam, input, browserPassword);
  const edit = async (change: { removeFactor?: true; factor?: typeof input.factor }) => {
    const body = { username: input.username, password: input.password, expectedRevision: 1, ...change };
    return s.sam.request(
      "PUT",
      `${profilePath}/${id}`,
      body,
      await privateProof(s.sam, browserPassword, await signInReplaceAction(id, body)),
    );
  };
  expect((await edit({})).status).toBe(409);
  expect(
    (await edit({ factor: { ...input.factor, enrollment: randomBytes(20).toString("hex") } })).status,
  ).toBe(409);
  expect((await edit({ removeFactor: true })).status).toBe(200);
  expect((await getProfiles(s.sam)).items.find((p) => p.id === id)).toMatchObject({
    factorEnabled: false,
    revision: 2,
  });
});
it("refuses to proceed after cancelling an active second step", async () => {
  const l = setup(),
    { s } = l;
  for (const row of (await s.su.query("select id from app.browser_sessions where user_id=$1", [s.samId]))
    .rows)
    await s.sam.request("DELETE", `/api/v1/browser-sessions/${row.id}`);
  const id = await saveProfile(
    s.sam,
    { ...approvedAccount(), factor: { kind: "fixture_totp", enrollment } },
    browserPassword,
  );
  const { operation, link, generation, socket } = await heldFixture(l, id);
  try {
    expect((await proceed(l, operation)).body).toEqual({ status: "factor" });
    const proof = await operationProof(l, operation, "factor");
    expect((await s.sam.request("POST", `${privatePath}/cancel`, { ...link, generation })).status).toBe(200);
    const n = s.sandboxd.stats().calls.contextPrivate;
    expect(
      (await s.sam.request("POST", `${privatePath}/factor`, { operation, answer: "00000000" }, proof)).status,
    ).toBeGreaterThanOrEqual(400);
    expect(s.sandboxd.stats().calls.contextPrivate).toBe(n);
  } finally {
    socket.close();
  }
});
