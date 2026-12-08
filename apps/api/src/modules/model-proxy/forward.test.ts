import { EventEmitter } from "node:events";
import type { FastifyReply, FastifyRequest } from "fastify";
import { describe, expect, it, vi } from "vitest";
import type { Egress } from "../../lib/egress";
import type { ProxyCaller } from "./auth";
import { forwardUpstream } from "./forward";

/**
 * 07.18.1 review IN-01: a client that disconnected while its request was being authenticated (before the forward's
 * close listener existed) never makes the proxy call the provider.
 */

function fakes(clientGone: boolean) {
  const fetch = vi.fn(async () => new Response(null, { status: 204 }));
  const egress = { fetch, bound: vi.fn() } as unknown as Egress;
  const raw = Object.assign(new EventEmitter(), { destroyed: clientGone, writableFinished: false });
  const reply = {
    raw,
    sent: false,
    status: vi.fn().mockReturnThis(),
    header: vi.fn().mockReturnThis(),
    send: vi.fn().mockReturnThis(),
  };
  const req = {
    // The request stream itself is destroyed once its body was read, whether or not the client is still there.
    raw: { destroyed: true, socket: { destroyed: clientGone } },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
  const caller = {
    claims: { use: "session", sub: "s", dev: "d", org: "o", rt: "claude-code" },
    session: null,
    account: { id: "a", label: "A", provider: "claude" },
    credential: "credential-never-logged",
  } as unknown as ProxyCaller;
  const input = {
    egress,
    provider: "anthropic" as const,
    caller,
    url: "https://api.anthropic.com/v1/messages",
    method: "POST" as const,
    headers: () => new Headers(),
    body: Buffer.from("{}"),
    req: req as unknown as FastifyRequest,
    reply: reply as unknown as FastifyReply,
  };
  return { fetch, input, reply };
}

describe("forwardUpstream: a client gone before the upstream call (review IN-01)", () => {
  it("never calls the provider when the client disconnected during authentication", async () => {
    const { fetch, input, reply } = fakes(true);
    await forwardUpstream(input);
    expect(fetch).not.toHaveBeenCalled();
    expect(reply.status).toHaveBeenCalledWith(502);
  });

  it("calls the provider while the client is still there", async () => {
    const { fetch, input } = fakes(false);
    await forwardUpstream(input);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
