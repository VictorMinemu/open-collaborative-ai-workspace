import { randomUUID } from "node:crypto";
import { CoordinationCase, CoordinationInbox, PreparationStatus } from "@ocw/contracts";
import { expect, it } from "vitest";
import { type BuiltApp, buildApp } from "../../app";
import { TestClient } from "../../testing";
import { useBackground } from "../../testing-background";
import { ok, type Res } from "../../testing-sandbox";

const fixture = useBackground();
it("rebuilds the API after a lost response and recovers the queued private handoff exactly once", async () => {
  const { s, personal } = fixture.get();
  const request = {
    kind: "request",
    subject: "Review the delivery window",
    recipientId: s.samId,
    requestId: randomUUID(),
    dueAt: null,
  };
  const preparation = "/api/v1/preparation";
  const coordination = "/api/v1/coordination";
  // Keep only the fixture's database, identity and Redis configuration across the two listeners.
  async function serve(test: (api: BuiltApp, sender: TestClient, recipient: TestClient) => Promise<void>) {
    const api = await buildApp(s.stack.env, { logger: false });
    try {
      const address = await api.app.listen({ host: "127.0.0.1", port: 0 });
      const sender = new TestClient(address, undefined, [...s.victor.cookies]);
      const recipient = new TestClient(address, undefined, [...s.sam.cookies]);
      await test(api, sender, recipient);
    } finally {
      api.app.server.closeAllConnections();
      await api.close();
    }
  }
  await serve(async (_, sender, recipient) => {
    await ok(
      recipient.request("POST", preparation, {
        agentId: personal,
        enabled: true,
        requestId: randomUUID(),
      }) as Promise<Res>,
    );
    await ok(sender.request("POST", coordination, request) as Promise<Res>, 201);
  });
  await serve(async (api, sender, recipient) => {
    const item = CoordinationCase.parse(
      await ok(sender.request("POST", coordination, request) as Promise<Res>, 201),
    );
    const status = async () =>
      PreparationStatus.parse(await ok(recipient.request("GET", preparation) as Promise<Res>));
    expect((await status()).briefs).toEqual([]);
    await api.core.jobs.drain("background.source");
    const after = await status();
    expect(after.remaining).toBe(2);
    expect(after.briefs.map((b) => b.caseId)).toEqual([item.id]);
    expect(
      PreparationStatus.parse(await ok(sender.request("GET", preparation) as Promise<Res>)).briefs,
    ).toEqual([]);
    const inbox = CoordinationInbox.parse(await ok(recipient.request("GET", coordination) as Promise<Res>));
    expect(inbox.cases).toEqual([item]);
    expect(item).toMatchObject({ state: "requested", events: [] });
  });
});
