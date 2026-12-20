import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { followClient, followTerms } from "../../testing-follow-ups";
import { ok, type Res } from "../../testing-sandbox";
import { canUseBackgroundClock } from "./test-routes";

const f = useBackground();
it("never exposes the fixture in production or when test routes are off", () => {
  expect(canUseBackgroundClock({ NODE_ENV: "production", OCW_TEST_ROUTES: "on" })).toBe(false);
  expect(canUseBackgroundClock({ NODE_ENV: "test", OCW_TEST_ROUTES: "off" })).toBe(false);
});
it("lets a synthetic owner advance the real due path without selecting any peer or organization", async () => {
  const { s, personal } = f.get();
  const path = `/api/v1/test/background/${personal}/advance`;
  const body = { minutes: 60 * 24 * 21 };
  for (const who of [s.victor, s.alex, s.eve])
    expect((await who.request("POST", path, body)).status).toBe(404);
  for (const request of [
    { minutes: -1 },
    { minutes: 80000 },
    { ...body, agentId: personal },
    { ...body, organizationId: s.orgB },
  ])
    expect((await s.sam.request("POST", path, request)).status).toBe(400);
  const client = followClient(s.sam, personal);
  const start = await client.apply(await client.create(followTerms()), "confirm");
  const advanced = await ok(s.sam.request("POST", path, body) as Promise<Res>);
  expect(advanced.due).toBe(1);
  const updated = await client.detail(start.id);
  expect(Date.parse(updated.nextReviewAt ?? "")).toBeGreaterThan(Date.parse(advanced.at));
  expect((await ok(s.sam.request("POST", path, { minutes: 0 }) as Promise<Res>)).due).toBe(0);
});
