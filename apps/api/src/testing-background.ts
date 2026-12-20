import { randomUUID } from "node:crypto";
import { Webhook } from "standardwebhooks";
import { afterAll, beforeAll } from "vitest";
import { type FakeModel, startFakeModel } from "./testing-ai";
import { type GreenMail, startGreenMail } from "./testing-mail";
import { ok, type Res, type SandboxStack, startSandboxStack } from "./testing-sandbox";
import { startTaskFor } from "./testing-tasks";
import { useTestWeb } from "./testing-web";

export function fixtureClock(at = "2026-03-23T08:00:00.000Z") {
  let instant = new Date(at).getTime();
  return {
    now: () => new Date(instant),
    advance: (ms: number) => {
      instant += ms;
    },
    set: (iso: string) => {
      instant = new Date(iso).getTime();
    },
  };
}

async function sources(s: SandboxStack) {
  const create = async (name: string, layout: "board" | "text") => {
    const channel = await ok(
      s.victor.request("POST", "/api/v1/channels", { name, visibility: "private", layout }) as Promise<Res>,
    );
    const id = channel.id as string;
    for (const member of [
      { kind: "agent", id: s.scoutId },
      { kind: "user", id: s.samId },
    ])
      await ok(s.victor.request("POST", `/api/v1/channels/${id}/members`, member) as Promise<Res>);
    return id;
  };
  const boardId = await create("follow-up-board", "board");
  const channelId = await create("follow-up-mail", "text");
  const card = await ok(
    s.sam.request("POST", `/api/v1/boards/${boardId}/cards`, {
      title: "Review dates",
      description: "Review delivery dates",
      clientMessageId: randomUUID(),
    }) as Promise<Res>,
  );
  const created = await ok(
    s.victor.request("POST", "/api/v1/automations", {
      name: "Delivery events",
      agentId: s.scoutId,
      instructions: "Review each delivery.",
      trigger: { kind: "webhook" },
      target: { kind: "channel", conversationId: channelId },
      inbound: { action: "post", askBot: true, config: { titlePointer: "/title", threadKeyPointer: "/id" } },
    }) as Promise<Res>,
    201,
  );
  const endpoint = created.automation.trigger.webhook.publicId as string;
  const signer = new Webhook(created.webhookSecret as string);
  const feed = {
    id: created.automation.id as string,
    async send(opts: { tamper?: boolean; id?: string } = {}) {
      const id = opts.id ?? randomUUID(),
        at = new Date(),
        payload = JSON.stringify({ id, title: "Arrival" });
      const resp = await fetch(`${s.stack.baseUrl}/api/v1/hooks/${endpoint}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "webhook-id": id,
          "webhook-timestamp": String(Math.floor(at.getTime() / 1000)),
          "webhook-signature": signer.sign(id, at, payload),
        },
        body: opts.tamper ? `${payload} ` : payload,
      });
      await resp.arrayBuffer();
      return { status: resp.status };
    },
  };
  return { boardId, cardId: card.messageId as string, channelId, feed };
}

/** A real tenant stack. The optional mailbox uses only the disposable GreenMail container.
 * All model and research routes stay on the local fakes. No business decision is stubbed. */
export function useBackground(opts: { mail?: boolean; bounded?: boolean; testRoutes?: "off" } = {}) {
  const web = useTestWeb();
  let s: SandboxStack;
  let fake: FakeModel | undefined;
  let mail: GreenMail | undefined;
  let fixture: Awaited<ReturnType<typeof setup>>;
  const clock = fixtureClock();
  const setup = async () => {
    if (opts.mail) mail = await startGreenMail();
    if (opts.bounded) fake = await startFakeModel();
    s = await startSandboxStack({
      env: {
        ...web.env(),
        ...(opts.testRoutes ? { OCW_TEST_ROUTES: opts.testRoutes } : {}),
        ...(mail ? { OCW_EGRESS_TEST_HOSTS: "127.0.0.1=127.0.0.1,greenmail=127.0.0.1" } : {}),
        ...(fake ? { OCW_AI_MOCK_BASE_URL: `${fake.baseUrl}/v1` } : {}),
      },
    });
    const nova = await ok(s.sam.request("POST", "/api/v1/agents/personal", { name: "Nova" }) as Promise<Res>);
    return {
      s,
      core: s.stack.built.core,
      personal: nova.agent.id as string,
      dm: nova.dmId as string,
      mail,
      fake,
      clock,
      webPage: web.page(),
      ...(await sources(s)),
    };
  };
  beforeAll(async () => {
    fixture = await setup();
  }, 240000);
  afterAll(async () => {
    try {
      await s?.stop();
    } finally {
      await mail?.stop();
      await fake?.stop();
    }
  });
  return {
    get: () => fixture,
    startTask: () => startTaskFor(s, { who: s.sam, conversationId: s.samDm, handle: null }),
  };
}
