import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSandboxdClient, SandboxdRefusedError, SandboxdUnavailableError } from "./client";

/**
 * The client's transport (07.8-24, WINDOWS #259). A package install may take up to 600 s at sandboxd; Node's global
 * fetch (undici) gives up on any answer whose headers take longer than 300 s, whatever the call's own deadline. The
 * client therefore uses its own dispatcher: each call's deadline (`timeoutMs`, AbortSignal) is the only limit. The
 * transport timeout is a test knob here, so the mechanism is proven in milliseconds instead of minutes.
 */
const TOKEN = "t".repeat(40);
const INFO = {
  version: "0.1.0",
  namespace: "ocw-test",
  dockerVersion: "29.8.2",
  dockerOk: true,
  runtimes: ["runc"],
  runtime: "hardened-runc",
  browserSandbox: null,
};

let server: Server;
let url = "";
let delayMs = 0;

beforeAll(async () => {
  server = createServer((req, res) => {
    setTimeout(() => {
      res.writeHead(req.headers.authorization === `Bearer ${TOKEN}` ? 200 : 401, {
        "content-type": "application/json",
      });
      res.end(JSON.stringify(INFO));
    }, delayMs);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("sandboxd client transport (#259)", () => {
  it("a transport header timeout shorter than the answer fails the call even within its own deadline", async () => {
    // undici's transport timers tick about every 500 ms: the answer comes well after the knob's 200 ms.
    delayMs = 2_500;
    const client = createSandboxdClient({ url, token: TOKEN, transportTimeoutMs: 200 });
    await expect(client.call("info", {}, { timeoutMs: 10_000 })).rejects.toBeInstanceOf(
      SandboxdUnavailableError,
    );
  });

  it("by default only the call's deadline limits it: a slow answer inside the deadline arrives", async () => {
    delayMs = 2_500;
    const client = createSandboxdClient({ url, token: TOKEN });
    const info = await client.call("info", {}, { timeoutMs: 10_000 });
    expect(info.dockerVersion).toBe("29.8.2");
  });

  it("and the call's deadline still ends a call that takes longer", async () => {
    delayMs = 600;
    const client = createSandboxdClient({ url, token: TOKEN });
    await expect(client.call("info", {}, { timeoutMs: 150 })).rejects.toBeInstanceOf(
      SandboxdUnavailableError,
    );
  });
});

describe("a live view's stream (ADR-0153)", () => {
  it("may stay silent for as long as its caller listens; any other body is still cut", async () => {
    const quiet = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write(" ");
      // Longer than the transport's knob and undici's timer tick.
      setTimeout(() => res.end(JSON.stringify(INFO)), 2_500);
    });
    await new Promise<void>((resolve) => quiet.listen(0, "127.0.0.1", resolve));
    const client = createSandboxdClient({
      url: `http://127.0.0.1:${(quiet.address() as AddressInfo).port}`,
      token: TOKEN,
      transportTimeoutMs: 200,
    });
    try {
      const [call, stream] = await Promise.allSettled([
        client.call("info", {}, { timeoutMs: 10_000 }),
        client.stream("info", {}).then((body) => new Response(body).json()),
      ]);
      expect(call.status).toBe("rejected");
      expect(stream).toMatchObject({ status: "fulfilled", value: { dockerVersion: "29.8.2" } });
    } finally {
      quiet.closeAllConnections();
      await new Promise<void>((resolve) => quiet.close(() => resolve()));
    }
  });
});

/**
 * 07.25-15 (D-31, D-38): the people's edit and move routes call ops plan 04 added. A sandboxd built before them does
 * not know the routes (`404 not_found "no such route"`) or refuses the new `ifSha` key of a write (`400
 * invalid_request`, its strict contract); a new sandboxd over an old `sbx` image answers `503 update_pending`. All three
 * are "the sandbox is being updated", never a missing file or a failing service.
 */
describe("an outdated sandboxd answers update_pending", () => {
  const TARGET = {
    orgId: "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
    agentId: "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c",
  };
  const SHA = "a".repeat(64);

  /** A client whose sandboxd always answers `status` with `{ error: { code, message } }`. */
  function answering(status: number, code: string, message: string) {
    const seen: Array<Record<string, unknown>> = [];
    const client = createSandboxdClient({
      url: "http://sandboxd.test",
      token: TOKEN,
      fetch: (async (_url: string, init: RequestInit) => {
        seen.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return new Response(JSON.stringify({ error: { code, message } }), {
          status,
          headers: { "content-type": "application/json" },
        });
      }) as unknown as typeof fetch,
    });
    return { client, seen };
  }

  async function refusal(p: Promise<unknown>): Promise<SandboxdRefusedError> {
    const err = await p.then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(SandboxdRefusedError);
    return err as SandboxdRefusedError;
  }

  it("an old sandboxd's route miss for filesSha or filesMove answers update_pending", async () => {
    const { client } = answering(404, "not_found", "no such route");
    const sha = await refusal(client.call("filesSha", { target: TARGET, path: "notes/a.md" }));
    expect([sha.op, sha.status, sha.code]).toEqual(["filesSha", 404, "update_pending"]);
    const move = await refusal(client.call("filesMove", { target: TARGET, from: "a.md", to: "b.md" }));
    expect([move.op, move.code]).toEqual(["filesMove", "update_pending"]);
  });

  it("a missing file stays not_found, and a route miss for an older op stays not_found", async () => {
    const missing = answering(404, "not_found", "no such file");
    expect((await refusal(missing.client.call("filesSha", { target: TARGET, path: "a.md" }))).code).toBe(
      "not_found",
    );
    const miss = answering(404, "not_found", "no such route");
    expect((await refusal(miss.client.call("filesStat", { target: TARGET, path: "a.md" }))).code).toBe(
      "not_found",
    );
  });

  it("an old sandboxd refusing a write that carries ifSha answers update_pending; without ifSha it stays invalid_request", async () => {
    const { client, seen } = answering(
      400,
      "invalid_request",
      "the request does not match the sandboxd contract",
    );
    const write = {
      target: TARGET,
      path: "a.md",
      content: "x",
      encoding: "utf8",
      mode: "overwrite",
    } as const;
    expect((await refusal(client.call("filesWrite", { ...write, ifSha: SHA }))).code).toBe("update_pending");
    expect(seen.at(-1)?.ifSha).toBe(SHA);
    expect((await refusal(client.call("filesWrite", write))).code).toBe("invalid_request");
    expect(
      (await refusal(client.call("filesSha", { target: TARGET, path: "a.md" }))).code,
      "only filesWrite carries ifSha",
    ).toBe("invalid_request");
  });

  it("a 503 update_pending (an old sbx image under a new sandboxd) is a refusal, not an unavailable service", async () => {
    const { client } = answering(503, "update_pending", "the sandbox image is updating; try again shortly");
    const err = await refusal(client.call("filesMove", { target: TARGET, from: "a.md", to: "b.md" }));
    expect([err.status, err.code]).toEqual([503, "update_pending"]);
    // Any other 5xx stays the service failing.
    const down = answering(503, "docker_unavailable", "docker is down");
    await expect(down.client.call("filesSha", { target: TARGET, path: "a.md" })).rejects.toBeInstanceOf(
      SandboxdUnavailableError,
    );
  });
});
