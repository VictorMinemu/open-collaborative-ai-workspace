import { randomUUID } from "node:crypto";
import { PULSE_DEFAULTS, PulsePreview, PulseView } from "@ocw/contracts";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { ok, type Res } from "../../testing-sandbox";

const f = useBackground({ bounded: true });
it("starts off, keeps previews read only and binds a shared limit and private bot to the reviewed terms", async () => {
  const { s, personal } = f.get();
  const other = String(
    (await ok(s.sam.request("POST", "/api/v1/agents/personal", { name: "Atlas" }) as Promise<Res>)).agent.id,
  );
  const path = (agent: string) => `/api/v1/background/${agent}/pulse`;
  const get = async (id: string) => PulseView.parse(await ok(s.sam.request("GET", path(id)) as Promise<Res>));
  expect(await get(personal)).toMatchObject({
    enabled: false,
    version: 0,
    limitVersion: 0,
    settings: null,
    balance: { dailyMicros: 0 },
    next: [],
  });
  const body = {
    expectedVersion: 0,
    expectedLimitVersion: 0,
    settings: { ...PULSE_DEFAULTS, timeZone: "Europe/Madrid", dailyMicros: 11001 },
  };
  const review = async (id: string, payload = body) =>
    PulsePreview.parse(await ok(s.sam.request("POST", `${path(id)}/preview`, payload) as Promise<Res>));
  const preview = await review(personal);
  expect(preview.next).toHaveLength(2);
  expect(preview.maximumMicros).toBeGreaterThan(0);
  const stale = await review(other);
  expect((await s.su.query("select * from app.pulse_enrollments")).rows).toEqual([]);
  expect((await s.su.query("select * from app.pulse_limits")).rows).toEqual([]);
  const save = { ...body, action: "enable", actionHash: preview.actionHash, requestId: randomUUID() };
  for (const who of [s.victor, s.alex, s.eve]) {
    expect((await who.request("GET", path(personal))).status).toBe(404);
    expect((await who.request("PUT", path(personal), save)).status).toBe(404);
  }
  expect((await s.sam.request("PUT", path(other), save)).status).toBe(409);
  const put = () => s.sam.request("PUT", path(personal), save) as Promise<Res>;
  const [first, again] = await Promise.all([ok(put()), ok(put())]);
  expect(again).toEqual(first);
  expect(first).toMatchObject({
    enabled: true,
    version: 1,
    limitVersion: 1,
    balance: { dailyMicros: 11001 },
  });
  expect(await get(other)).toMatchObject({ enabled: false, otherPulses: 1, limitVersion: 1 });
  expect(
    (
      await s.sam.request("PUT", path(other), {
        ...save,
        requestId: randomUUID(),
        actionHash: stale.actionHash,
      })
    ).status,
  ).toBe(409);
  const after = { ...body, expectedLimitVersion: 1, settings: { ...body.settings, dailyMicros: 20000 } };
  const edit = await review(other, after);
  await ok(
    s.sam.request("PUT", path(other), {
      ...after,
      action: "enable",
      actionHash: edit.actionHash,
      requestId: randomUUID(),
    }) as Promise<Res>,
  );
  expect(await get(personal)).toMatchObject({
    enabled: true,
    version: 1,
    limitVersion: 2,
    balance: { dailyMicros: 20000 },
    otherPulses: 1,
  });
  const audit = (
    await s.su.query("select metadata,result from app.audit_events where action like 'background.pulse_%'")
  ).rows;
  expect(audit.filter((r) => r.result === "success")).toHaveLength(2);
  expect(audit.some((r) => r.result === "denied")).toBe(true);
  expect(JSON.stringify(audit)).not.toContain("Madrid");
  await s.su.query("update app.agents set status='disabled' where id=$1", [personal]);
  expect((await s.sam.request("GET", path(personal))).status).toBe(404);
});
