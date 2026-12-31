import { createServer, type Server } from "node:http";
import type { NativeAgent } from "../../../infra/sandbox/test/native-agent.mjs";
import { type FakeSandboxdServer, type Json, ok, type Res, type SandboxStack } from "./testing-sandbox";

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

/** What a model says of a page of the local login site, read from its snapshot alone (ADR-0188). */
function readsLoginPage(text: string): Json {
  const ref = (role: string, name: string) =>
    text
      .split("\n")
      .map((line) => /^\s*- \[(\w+)\] (\w+) "([^"]*)"/.exec(line))
      .find((m) => m?.[2] === role && m[3] === name)?.[1];
  const fields = [
    { kind: "username", name: "Email or username", label: "Your Acme user" },
    { kind: "password", name: "Password", label: "Your Acme password" },
    { kind: "code", name: "6-digit code", label: "The code they sent you" },
  ].flatMap(({ kind, name, label }) => {
    const at = ref("textbox", name);
    return at ? [{ ref: at, kind, label }] : [];
  });
  if (fields.length === 0) return { next: "in" };
  const no = /(The password is incorrect|That code is not valid)/.exec(text)?.[1];
  return {
    next: "ask",
    fields,
    submit: ref("button", "Sign in") ?? ref("button", "Verify"),
    ...(no ? { refused: true, message: no } : {}),
  };
}

/** The bot and the person of a sign-in on that site: the bot looks and describes, the person answers the card. */
export function loginOnCard(p: {
  s: SandboxStack;
  call: (name: string, ev: Json, body?: Json) => Promise<Res>;
  people: (method: string, path: string, body?: Json) => Promise<Json>;
}) {
  const goOn = async (ev: Json): Promise<Json> => {
    let said: Json = {};
    for (let i = 0; i < 40; i += 1) {
      const text = String((await ok(p.call("snapshot", ev))).text);
      if (!text.includes("Loading")) {
        said = await ok(p.call("signin", ev, { reason: "Read the invoices", ...readsLoginPage(text) }));
        if (said.status !== "filled" && said.status !== "look") return said;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error(`the sign-in went nowhere: ${JSON.stringify(said)}`);
  };
  const cardOf = async (contextId: string) =>
    (
      await p.s.su.query(
        "select card_message_id as id from app.browser_signin_requests where context_id = $1 order by created_at desc limit 1",
        [contextId],
      )
    ).rows[0]?.id as string;
  const path = (id: string) => `/api/v1/browser/sign-in-requests/${id}`;
  /** The person's answer, and the bot's turn after it; the card as it is then. */
  const answer = async (id: string, values: Json): Promise<Json> => {
    const { stepNo } = await p.people("GET", path(id));
    await p.people("POST", path(id), { action: "submit", stepNo, values, save: true });
    const { rows } = await p.s.su.query(
      "select payload from app.stream_events where type = 'agent.card_action.v1' and payload->'cardAction'->>'messageId' = $1 order by seq desc limit 1",
      [id],
    );
    await goOn(rows[0]?.payload as Json);
    return p.people("GET", path(id));
  };
  return { goOn, cardOf, answer, view: (id: string) => p.people("GET", path(id)) };
}
