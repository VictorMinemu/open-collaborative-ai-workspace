import { randomUUID } from "node:crypto";
import { PULSE_DEFAULTS, PulsePreview } from "@ocw/contracts";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { ok, type Res } from "../../testing-sandbox";
import { createPermissionService } from "../organization";
import { confirmPulse, previewPulse } from "./pulse";
import { pulseBalance, reservePulse } from "./pulse-ledger";
import { preparePulse } from "./testing-pulse";

const f = useBackground({ bounded: true });
it("cancels selected work before it can acquire a permit and preserves a hold across disable", async () => {
  const a = await preparePulse(f),
    b = await preparePulse(f, { second: true });
  const { core, s, now, ctx } = a;
  const deps = { core, perms: createPermissionService(core) };
  const path = `/api/v1/background/${a.agentId}/pulse`;
  const disable = { action: "disable" as const, expectedVersion: 1, requestId: randomUUID() };
  expect(await ok(s.sam.request("PUT", path, disable) as Promise<Res>)).toMatchObject({
    enabled: false,
    next: [],
    version: 2,
  });
  expect(await core.db.withTenant(ctx, (tx) => reservePulse(tx, core, a.lease, now))).toEqual({
    ok: false,
    reason: "interrupted",
  });
  const reserved = await core.db.withTenant(ctx, (tx) => reservePulse(tx, core, b.lease, now));
  expect(reserved.ok).toBe(true);
  const change = {
    expectedVersion: 1,
    expectedLimitVersion: 1,
    settings: { ...PULSE_DEFAULTS, timeZone: "UTC" },
  };
  const reviewed = PulsePreview.parse(
    await core.db.withTenant(ctx, (tx) => previewPulse(tx, deps, b.agentId, change, now)),
  );
  await expect(
    core.db.withTenant(ctx, (tx) =>
      confirmPulse(
        tx,
        deps,
        b.agentId,
        { ...change, action: "enable", actionHash: reviewed.actionHash, requestId: randomUUID() },
        now,
      ),
    ),
  ).rejects.toMatchObject({ statusCode: 409 });
  await core.db.withTenant(ctx, (tx) =>
    confirmPulse(tx, deps, b.agentId, { ...disable, requestId: randomUUID() }, now),
  );
  expect(await core.db.withTenant(ctx, (tx) => pulseBalance(tx, now))).toMatchObject({
    reservedMicros: b.quote.maximumMicros,
  });
  expect(await a.count()).toBe(0);
  expect(
    (await s.su.query("select state from app.background_occurrences where id=$1", [a.lease.id])).rows[0]
      .state,
  ).toBe("cancelled");
});
