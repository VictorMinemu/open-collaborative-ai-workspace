import { mkdtemp, realpath, stat } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { FolderModelRelay } from "./model-relay.js";

async function call(socketPath: string, path: string, method = "POST") {
  return new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
    const req = request(
      {
        socketPath,
        path,
        method,
        headers: {
          authorization: "Bearer worker",
          cookie: "worker=untrusted",
          "content-type": "application/json",
          "openai-organization": "ignored",
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (c) => chunks.push(c));
        response.on("error", reject);
        response.on("end", () =>
          resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString() }),
        );
      },
    );
    req.on("error", reject);
    req.end(method === "POST" ? '{"model":"sample"}' : undefined);
  });
}
it.each(["codex", "claude-code"] as const)(
  "keeps the %s model grant outside the adapter and accepts only its live proxy methods",
  async (runtime) => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "relay-")));
    const calls: URL[] = [];
    let current = true;
    const relay = await FolderModelRelay.open(
      home,
      runtime,
      async () => {
        if (!current) throw new Error("expired");
      },
      async (url, options) => {
        calls.push(url);
        const headers = new Headers(options.headers);
        expect(headers.get("authorization")).toBe("Bearer synthetic");
        expect(headers.has("cookie")).toBe(false);
        expect(headers.has("openai-organization")).toBe(false);
        expect(options.redirect).toBe("error");
        return new Response("data: complete\n\n", { headers: { "content-type": "text/event-stream" } });
      },
    );
    try {
      const baseUrl =
        runtime === "codex"
          ? "https://example.test/api/v1/model-proxy/openai/v1"
          : "https://example.test/api/v1/model-proxy/anthropic";
      const route = runtime === "codex" ? "/v1/responses" : "/v1/messages?beta=true";
      expect((await stat(relay.path)).mode & 0o077).toBe(0);
      expect((await call(relay.path, route)).status).toBe(403);
      relay.grant(
        { baseUrl, token: "synthetic", expiresAt: new Date(Date.now() + 10000).toISOString() },
        "catalog",
      );
      expect((await call(relay.path, route)).status).toBe(403);
      expect((await call(relay.path, "/v1/models", "GET")).status).toBe(200);
      relay.grant(
        { baseUrl, token: "synthetic", expiresAt: new Date(Date.now() + 10000).toISOString() },
        "session",
      );
      for (const path of [
        "https://other.example/v1/messages",
        "/login",
        "/v1/files",
        "/v1/../secrets",
        "/v1/messages?url=bad",
        runtime === "codex" ? "/v1/messages" : "/v1/responses",
      ])
        expect((await call(relay.path, path)).status).toBe(403);
      expect(await call(relay.path, route)).toEqual({ status: 200, body: "data: complete\n\n" });
      expect(calls[1]?.toString()).toBe(baseUrl + (runtime === "codex" ? "/responses" : route));
      current = false;
      expect((await call(relay.path, route)).status).toBe(403);
      expect(calls).toHaveLength(2);
    } finally {
      await relay.close();
    }
  },
);
