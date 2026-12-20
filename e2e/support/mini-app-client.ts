import { randomUUID } from "node:crypto";
import { expect, type Page, type Route } from "@playwright/test";
import {
  isMiniAppChange,
  type MiniAppCall,
  MiniAppMount,
  MiniAppRpc,
  MiniAppRpcReply,
  type MiniAppScope,
} from "../../packages/contracts/src/mini-app-api";
import { miniAppLimits } from "../../packages/contracts/src/mini-app-limits";
import { apiBody, appPath, type MemberSession, requestAs } from "./mini-apps";

/** Fixture writes go through the same authenticated mount, schema, receipt
 * and quotas as the parent. Never arrange row state through the database. */
export async function appClient(who: MemberSession, scope: MiniAppScope) {
  const prefix = appPath(scope.appId);
  const { mountId, handle } = MiniAppMount.parse(await apiBody(who, "POST", prefix + "/mounts", { scope }));
  const ref = { mountId, scope, handle };
  let seq = 0;
  async function send(call: MiniAppCall) {
    const body = MiniAppRpc.parse({
      ...ref,
      seq: ++seq,
      call,
      ...(isMiniAppChange(call)
        ? { confirmation: { id: randomUUID(), issuedAt: new Date().toISOString() } }
        : {}),
    });
    return requestAs(who, "POST", prefix + "/rpc", body);
  }
  async function run(call: MiniAppCall) {
    const response = await send(call);
    try {
      if (response.status() !== 200)
        throw new Error("Workspace operation refused (" + response.status() + ").");
      const parsed = MiniAppRpcReply.safeParse(await response.json());
      if (!parsed.success) throw new Error("Unknown workspace reply.");
      expect(parsed.data).toMatchObject({ scope, mountId, seq, alias: call.alias, op: call.op });
      return parsed.data.result;
    } finally {
      await response.dispose();
    }
  }
  return {
    mountId,
    send,
    run,
    close: async () => {
      const response = await requestAs(who, "POST", prefix + "/close", ref);
      expect([200, 404, 409]).toContain(response.status());
      await response.dispose();
    },
  };
}

export async function arrangeRows(who: MemberSession, scope: MiniAppScope, rows: number) {
  if (!Number.isInteger(rows) || rows <= 0 || rows >= miniAppLimits.rows)
    throw new Error("Expected a bounded row fixture.");
  const batch = miniAppLimits.startsPerMinute - 2;
  for (let first = 0; first < rows; first += batch) {
    const c = await appClient(who, scope);
    try {
      for (let i = first; i < Math.min(rows, first + batch); i++) {
        const created = await c.run({
          op: "ocw.db.create",
          alias: "visits",
          values: { site: "Routine " + (i + 1), due: "2026-12-04", priority: 2, status: "Scheduled" },
        });
        if (created.kind !== "saved")
          throw new Error("Workspace row seed stopped at " + i + " out of " + rows);
      }
    } finally {
      await c.close();
    }
  }
}

/** Wait until two people have independently confirmed. Delay delivery only,
 * preserving cookies, the approved operation and both real server replies. */
export async function raceChanges(a: Page, b: Page, op: "ocw.db.update" | "ocw.db.create") {
  const pattern = "**/api/v1/mini-apps/*/rpc";
  const ready = Promise.withResolvers<void>();
  const arrivals = new Set<Page>();
  const hold = (page: Page) => async (route: Route) => {
    const req = route.request();
    if (req.method() === "POST" && req.postDataJSON()?.call?.op === op) {
      arrivals.add(page);
      if (arrivals.size === 2) ready.resolve();
      await ready.promise;
    }
    await route.continue();
  };
  const first = hold(a),
    second = hold(b);
  await a.route(pattern, first);
  await b.route(pattern, second);
  async function reply(page: Page) {
    const r = await page.waitForResponse(
      (r) =>
        r.url().endsWith("/rpc") &&
        r.request().method() === "POST" &&
        r.request().postDataJSON()?.call?.op === op,
      { timeout: 25_000 },
    );
    expect(r.status()).toBe(200);
    const parsed = MiniAppRpcReply.safeParse(await r.json());
    if (!parsed.success) throw new Error("Expected a bounded race result.");
    return parsed.data.result;
  }
  const controls = [a, b].map((p) =>
    p
      .getByRole("dialog", { name: "Confirm change" })
      .getByRole("button", { name: "Save changes", exact: true }),
  );
  try {
    const [one, two] = await Promise.all([reply(a), reply(b), ...controls.map((button) => button.click())]);
    expect(arrivals.size).toBe(2);
    if (one.kind === "saved" && two.kind === "error") return { winner: a, loser: b, saved: one, error: two };
    if (two.kind === "saved" && one.kind === "error") return { winner: b, loser: a, saved: two, error: one };
    throw new Error("Expected exactly one committed change.");
  } finally {
    ready.resolve();
    await a.unroute(pattern, first);
    await b.unroute(pattern, second);
  }
}
