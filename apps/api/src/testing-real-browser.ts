import { createServer, type Server } from "node:http";
import type { NativeAgent } from "../../../infra/sandbox/test/native-agent.mjs";
import type { FakeSandboxdServer, Json } from "./testing-sandbox";

const PAGE_OPS: Record<string, string> = {
  open: "contextOpen",
  navigate: "contextNavigate",
  snapshot: "contextSnapshot",
  act: "contextAct",
  screenshot: "contextScreenshot",
  wait: "contextWait",
  "export-state": "contextExportState",
  close: "contextClose",
  hold: "contextHold",
  lock: "contextLock",
  signin: "contextSignIn",
  file: "contextFile",
};
const NOT_FOUND = new Set(["no_context"]);

/** sandboxd's page routes on a real browser agent; everything else goes to the in-memory sandboxd. */
export function bridge(agent: () => NativeAgent, inner: FakeSandboxdServer): Promise<Server> {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks);
    const op = PAGE_OPS[/^\/v1\/browsers\/contexts\/([a-z-]+)$/.exec(req.url ?? "")?.[1] ?? ""];
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    try {
      if (op) {
        const { target: _target, reason: _reason, ...input } = JSON.parse(raw.toString("utf8")) as Json;
        // sandboxd sends a file in parts; a small one is one part.
        const out = await agent().call(op, op === "contextFile" ? { ...input, at: 0 } : input);
        if (!out.ok) {
          send(NOT_FOUND.has(out.error.code) ? 404 : 409, {
            error: { code: out.error.code, message: "refused" },
          });
          return;
        }
        const result = out.result as Json;
        if (op === "contextScreenshot") delete result.maskRects;
        send(
          200,
          op === "contextHold"
            ? { held: input.hold === true }
            : op === "contextLock"
              ? { locked: true }
              : op === "contextOpen"
                ? { contextId: input.contextId }
                : op === "contextClose"
                  ? { closed: true }
                  : result,
        );
        return;
      }
      const up = await fetch(`${inner.url}${req.url}`, {
        method: req.method ?? "GET",
        headers: {
          authorization: req.headers.authorization ?? "",
          "content-type": req.headers["content-type"] ?? "application/json",
        },
        ...(raw.length ? { body: raw } : {}),
      });
      res.writeHead(up.status, { "content-type": up.headers.get("content-type") ?? "application/json" });
      res.end(Buffer.from(await up.arrayBuffer()));
    } catch {
      send(500, { error: { code: "internal", message: "bridge" } });
    }
  });
  return new Promise((done) => server.listen(0, "127.0.0.1", () => done(server)));
}
