import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { KeyUses, keyUseAction } from "@ocw/contracts";
import { afterAll, beforeAll, expect } from "vitest";
import { keyOwnerPassword, keyUseFixture } from "./testing-key-use";
import { keysFixture } from "./testing-keys";
import { CELL_TOKEN, type Fixture } from "./testing-tool-approvals";
import { privateProof } from "./testing-vault";

export async function toolPost(f: Fixture, path: string, input: unknown) {
  const res = await fetch(`${f.stack.baseUrl}/agent-channel/v1/${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${CELL_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  const body = (await res.json()) as {
    error?: { code: string; details?: unknown };
    allowed?: boolean;
    reason?: string;
    approval?: { id: string };
  };
  return { status: res.status, code: body.error?.code ?? body.reason, body };
}
export function useChannel() {
  const setup = keysFixture("fake-kc");
  let host = "",
    hits = 0;
  const fake = createServer((req, res) => {
    hits++;
    if (!req.headers.authorization) {
      res.writeHead(401);
      res.end();
      return;
    }
    if (req.url?.includes("lost")) {
      req.socket.destroy();
      return;
    }
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("done");
  });
  beforeAll(async () => {
    await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
    host = `fake-kc:${(fake.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    fake.closeAllConnections();
    await new Promise<void>((r) => fake.close(() => r()));
  });
  const start = async (path = "/v1/synthetic", keyValue?: string) => {
    const f = setup();
    const { turn, input } = await keyUseFixture(f, host, keyValue);
    const body = {
      ...input.args,
      url: `http://${host}${path}`,
      eventId: turn.eventId,
      agentId: turn.agentId,
    };
    const call = (patch: Record<string, unknown> = {}) => toolPost(f, "http-requests", { ...body, ...patch });
    const get = async () => KeyUses.parse((await f.sam.request("GET", "/api/v1/keychain/uses")).body);
    const request = async () => {
      const item = (await get()).pending.find((r) => r.item.id === input.vaultItemId);
      if (!item) throw new Error("No pending use");
      return item;
    };
    const authorize = async () => {
      const r = await request();
      const proof = await privateProof(
        f.sam,
        keyOwnerPassword,
        await keyUseAction(r.id, r.item.revision, r.actionHash, "once"),
      );
      expect(
        (
          await f.sam.request(
            "POST",
            `/api/v1/keychain/uses/${r.id}/decision`,
            { decision: "allow", actionHash: r.actionHash, scope: "once" },
            proof,
          )
        ).status,
      ).toBe(200);
      return r;
    };
    const state = async () =>
      (
        await f.su.query<{
          id: string;
          continuation_id: string | null;
          approval_id: string | null;
          status: string;
        }>("select * from app.key_use_requests where vault_item_id=$1 order by created_at asc", [
          input.vaultItemId,
        ])
      ).rows[0];
    return { f, turn, input, body, call, authorize, request, state, get };
  };
  return { setup, start, hits: () => hits };
}
