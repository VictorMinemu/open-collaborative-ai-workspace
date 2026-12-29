import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activeConnectorLoopbackAddress,
  awaitConnectorRelease,
  CONNECTOR_LOOPBACK_PATH,
  cancelAllConnectorLoopbacks,
  cancelConnectorLoopback,
  connectorLoopbackCommand,
  prepareConnectorLoopback,
} from "./connector-loopback";

/**
 * ADR-0116: main's one-shot listener that receives the release of an installed connector sign-in. Only a browser on
 * this machine reaches it, so a victim consenting to someone else's flow elsewhere never hands over a release.
 */

const release = () => randomBytes(32).toString("base64url");

type Res = { status: number; headers: Record<string, string | string[] | undefined>; body: string };

function get(port: number, path: string, opts: { host?: string; method?: string } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: opts.method ?? "GET",
        headers: { host: opts.host ?? `127.0.0.1:${port}`, cookie: "ocw_session=secret" },
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => {
          body += c;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

const path = (flowToken: string, r: string) => `${CONNECTOR_LOOPBACK_PATH}/${flowToken}?release=${r}`;

let logs: string[];
beforeEach(() => {
  logs = [];
  for (const m of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
  }
});
afterEach(() => {
  cancelAllConnectorLoopbacks();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("connector sign-in loopback", () => {
  it("binds 127.0.0.1 on a random unprivileged port with a fresh 43-char flow token", async () => {
    const a = await prepareConnectorLoopback();
    expect(a.flowToken).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(a.port).toBeGreaterThanOrEqual(1024);
    expect(activeConnectorLoopbackAddress()).toMatchObject({ address: "127.0.0.1", port: a.port });
    const b = await prepareConnectorLoopback();
    expect(b.flowToken).not.toBe(a.flowToken);
    // One pending flow at a time: the newer one cancelled the older.
    expect(await awaitConnectorRelease(a.flowToken)).toEqual({ ok: false, reason: "cancelled" });
  });

  it("hands over the release of the one request for its flow token, with a fixed page, then closes", async () => {
    const { port, flowToken } = await prepareConnectorLoopback();
    const result = awaitConnectorRelease(flowToken);
    const r = release();
    const res = await get(port, path(flowToken, r));
    expect(res.status).toBe(200);
    expect(res.body).toContain("Done. Return to Tandem.");
    expect(res.body).not.toContain(r);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
    expect(String(res.headers["content-security-policy"])).toContain("default-src 'none'");
    expect(await result).toEqual({ ok: true, release: r });
    // A second request finds nothing listening.
    await expect(get(port, path(flowToken, release()))).rejects.toThrow();
    expect(activeConnectorLoopbackAddress()).toBeNull();
    expect(logs.join("\n")).not.toContain(r);
  });

  it("refuses another flow token, another host, another method or path, and a malformed release; keeps waiting", async () => {
    const { port, flowToken } = await prepareConnectorLoopback();
    const result = awaitConnectorRelease(flowToken);
    const other = randomBytes(32).toString("base64url");
    for (const res of [
      await get(port, path(other, release())),
      await get(port, path(flowToken, release()), { host: `localhost:${port}` }),
      await get(port, path(flowToken, release()), { host: `evil.example:${port}` }),
      await get(port, path(flowToken, release()), { method: "POST" }),
      await get(port, `/auth/callback?release=${release()}`),
      await get(port, `${CONNECTOR_LOOPBACK_PATH}/${flowToken}?release=short`),
      await get(port, `${CONNECTOR_LOOPBACK_PATH}/${flowToken}`),
      await get(port, `${path(flowToken, release())}&code=x`),
      await get(port, `${path(flowToken, release())}&release=${release()}`),
    ])
      expect(res.status).toBe(404);
    // Still listening for the right one.
    const r = release();
    expect((await get(port, path(flowToken, r))).status).toBe(200);
    expect(await result).toEqual({ ok: true, release: r });
  });

  it("times out, freeing the port", async () => {
    const { flowToken } = await prepareConnectorLoopback({ timeoutMs: 20 });
    expect(await awaitConnectorRelease(flowToken)).toEqual({ ok: false, reason: "timeout" });
    expect(activeConnectorLoopbackAddress()).toBeNull();
  });

  it("cancel ends the flow; an unknown token is ignored and awaits as cancelled", async () => {
    const { flowToken } = await prepareConnectorLoopback();
    const result = awaitConnectorRelease(flowToken);
    cancelConnectorLoopback(release());
    expect(activeConnectorLoopbackAddress()).not.toBeNull();
    cancelConnectorLoopback(flowToken);
    expect(await result).toEqual({ ok: false, reason: "cancelled" });
    expect(await awaitConnectorRelease(release())).toEqual({ ok: false, reason: "cancelled" });
  });

  it("a release already received is returned to a later await", async () => {
    const { port, flowToken } = await prepareConnectorLoopback();
    const r = release();
    expect((await get(port, path(flowToken, r))).status).toBe(200);
    expect(await awaitConnectorRelease(flowToken)).toEqual({ ok: true, release: r });
    // Handed over once only.
    expect(await awaitConnectorRelease(flowToken)).toEqual({ ok: false, reason: "cancelled" });
  });

  it("the IPC command is schema-checked and refused when the window is no longer authorized", async () => {
    expect(await connectorLoopbackCommand({ op: "nope" }, () => true)).toBeNull();
    expect(await connectorLoopbackCommand({ op: "prepare", extra: 1 }, () => true)).toBeNull();
    expect(await connectorLoopbackCommand({ op: "prepare" }, () => false)).toBeNull();
    const prepared = (await connectorLoopbackCommand({ op: "prepare" }, () => true)) as {
      port: number;
      flowToken: string;
    };
    expect(prepared.flowToken).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    const waiting = connectorLoopbackCommand({ op: "await", flowToken: prepared.flowToken }, () => true);
    expect(await connectorLoopbackCommand({ op: "cancel", flowToken: prepared.flowToken }, () => true)).toBe(
      true,
    );
    expect(await waiting).toEqual({ ok: false, reason: "cancelled" });
  });
});
