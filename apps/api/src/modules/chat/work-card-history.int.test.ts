import {
  AgentCard,
  AiChatSnapshot,
  type Message,
  MessagePage,
  NotificationList,
  PinnedMessageList,
  SavedList,
  ThreadResponse,
} from "@ocw/contracts";
import { expect, it } from "vitest";
import { type TestClient, WEB_ORIGIN } from "../../testing";
import { subscribeTopic } from "../../testing-ai";
import { keysFixture } from "../../testing-keys";
import { ok } from "../../testing-tool-approvals";
import { launchCardFixture } from "../../testing-work-launch";
import { loadDirectory } from "./directory";
import { listMessages } from "./service";

const fixture = keysFixture();
const { launch, run, world } = launchCardFixture(fixture);
type Launch = Awaited<ReturnType<typeof launch>>;

function historyPaths({ source, messageId }: Launch) {
  const id = source.conversationId;
  if (source.kind === "thread")
    return [source.threadRootId, messageId].map((root) => `/api/v1/messages/${root}/thread`);
  if (source.kind === "ai_chat") return [`/api/v1/ai-chats/${id}`, `/api/v1/ai-chats/${id}/messages`];
  const path = `/api/v1/conversations/${id}/messages`;
  return [path, `${path}?around=${messageId}`, `${path}?after=0`];
}

function notice(item: Launch, messages: Message[]) {
  const match = messages.filter((m) => m.id === item.messageId);
  expect(match).toHaveLength(1);
  expect(match[0]).toMatchObject({ authorKind: "system", authorId: null, body: "Work Zone update" });
  return match[0]?.card;
}

function neutral(item: Launch, value: unknown) {
  const wire = JSON.stringify(value);
  for (const fact of [
    item.id,
    item.generation,
    world().deviceId,
    "Team Mac",
    "Review the private deployment plan",
  ])
    expect(wire.includes(fact)).toBe(false);
}

async function history(item: Launch, who: TestClient, path: string, denied = false) {
  const body = await ok(who.request("GET", path));
  if (denied) neutral(item, body);
  if (item.source.kind === "thread") {
    const { root, replies } = ThreadResponse.parse(body);
    expect(root.id).toBe(item.source.threadRootId);
    return notice(item, replies);
  }
  const page =
    item.source.kind === "ai_chat" && !path.endsWith("/messages")
      ? AiChatSnapshot.parse(body)
      : MessagePage.parse(body);
  return notice(item, page.messages);
}

it.each(["channel", "thread", "ai_chat"] as const)(
  "rechecks the current %s card after a missed update, a new viewer and source loss",
  async (kind) => {
    const f = fixture();
    const item = await launch(kind);
    const paths = historyPaths(item);
    const initial = AgentCard.parse(await history(item, f.sam, paths[0]!));
    expect(initial.workCard).toEqual({
      kind: "launch",
      initiatorId: f.victorId,
      sessionId: item.id,
      generation: item.generation,
    });
    const topic = `conv:${item.source.conversationId}`;
    const first = await subscribeTopic(f.stack.baseUrl, f.sam, topic, 0);
    let cursor: number;
    try {
      expect(first.outcome).toBe("subscribed");
      await first.waitFor(() =>
        first.durable("message.created").some((e) => JSON.stringify(e.data).includes(item.messageId)),
      );
      neutral(item, first.durable());
      cursor = Math.max(...first.durable().map((e) => e.seq));
    } finally {
      first.close();
    }

    await run(item);
    // Only the invalidation is durable. Reconnecting readers fetch their own live projection.
    const again = await subscribeTopic(f.stack.baseUrl, f.sam, topic, cursor);
    try {
      expect(again.outcome).toBe("subscribed");
      await again.waitFor(() => again.durable("message.updated").length > 0);
      for (const event of again.durable("message.updated"))
        expect(event.data).toEqual({ workCard: { messageId: item.messageId } });
      neutral(item, again.durable());
    } finally {
      again.close();
    }
    for (const path of paths) {
      const live = AgentCard.parse(await history(item, f.sam, path));
      expect(live.workCard).toEqual(initial.workCard);
      expect(live.status).toBe("running");
      expect(live.version).toBeGreaterThan(initial.version);
      expect(await history(item, f.luis, path, true)).toBeUndefined();
      expect((await f.eve.request("GET", path)).status).toBe(404);
    }
    await item.revoke();
    const rejoin = await subscribeTopic(f.stack.baseUrl, f.sam, topic, cursor);
    try {
      // A deleted root leaves the channel readable. Losing channel or AI chat access blocks replay.
      expect(rejoin.outcome).toBe(kind === "thread" ? "subscribed" : "error");
      if (kind !== "thread") expect(rejoin.durable()).toHaveLength(0);
      neutral(item, rejoin.durable());
    } finally {
      rejoin.close();
    }
    for (const path of paths) {
      if (kind === "thread") {
        expect(await history(item, f.sam, path, true)).toBeUndefined();
      } else {
        const denied = await f.sam.request("GET", path);
        expect(denied.status).toBe(404);
        neutral(item, denied.body);
      }
    }
  },
);

it("keeps saved, pinned, exported and notification text neutral after session access changes", async () => {
  const f = fixture();
  const item = await launch("channel");
  const base = `/api/v1/conversations/${item.source.conversationId}`;
  const historyPath = `${base}/messages`;
  const initial = AgentCard.parse(await history(item, f.sam, historyPath));
  await run(item);
  const live = AgentCard.parse(await history(item, f.sam, historyPath));
  expect(live.status).toBe("running");
  expect(live.version).toBeGreaterThan(initial.version);
  await ok(f.sam.request("PUT", `${base}/pins/${item.messageId}`));
  await ok(f.sam.request("PUT", `/api/v1/messages/${item.messageId}/save`));
  const mention = await ok(f.victor.request("POST", historyPath, { body: "@sam Check this decision." }));
  const ancillary = async () => {
    const pins = await ok(f.sam.request("GET", `${base}/pins`));
    const saves = await ok(f.sam.request("GET", "/api/v1/saved"));
    expect(
      notice(
        item,
        PinnedMessageList.parse(pins).pins.map((p) => p.message),
      ),
    ).toBeUndefined();
    expect(
      notice(
        item,
        SavedList.parse(saves).items.map((p) => p.message),
      ),
    ).toBeUndefined();
    const inbox = await ok(f.sam.request("GET", "/api/v1/notifications?filter=all"));
    const { items } = NotificationList.parse(inbox);
    expect(items.find((n) => n.messageId === mention.id)?.snippet).toContain("Check this decision");
    expect(items.some((n) => n.messageId === item.messageId)).toBe(false);
    const response = await fetch(`${f.stack.baseUrl}${base}/export`, {
      method: "POST",
      headers: { origin: WEB_ORIGIN, cookie: f.sam.cookieHeader, "content-type": "application/json" },
      body: JSON.stringify({ format: "markdown", destination: "download" }),
    });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text.includes("Work Zone update")).toBe(true);
    neutral(item, [pins, saves, inbox, text]);
  };
  await ancillary();
  const rule = await ok(
    f.victor.request("POST", "/api/v1/permission-rules", {
      subjectKind: "user",
      subjectId: f.samId,
      scopeUnitId: world().unitId,
      permission: "work_session.read",
      effect: "deny",
    }),
  );
  try {
    for (const path of historyPaths(item)) expect(await history(item, f.sam, path, true)).toBeUndefined();
    await ancillary();
  } finally {
    await ok(f.victor.request("DELETE", `/api/v1/permission-rules/${rule.id}`));
  }
  expect((await history(item, f.sam, historyPath))?.workCard).toEqual(initial.workCard);
});

it("keeps ordinary text and history without an installed reader inert", async () => {
  const f = fixture();
  const item = await launch("channel");
  await run(item);
  const id = item.source.conversationId;
  const path = `/api/v1/conversations/${id}/messages`;
  const copy = await ok(f.sam.request("POST", path, { body: "Work Zone update" }));
  const { messages } = MessagePage.parse(await ok(f.sam.request("GET", path)));
  expect(notice(item, messages)?.status).toBe("running");
  const human = messages.find((m) => m.id === copy.id);
  expect(human?.authorKind).toBe("user");
  expect(human?.card).toBeUndefined();
  const core = f.stack.built.core;
  const plain = await core.db.withTenant({ organizationId: f.orgA, userId: f.samId }, async (tx) =>
    listMessages(tx, id, await loadDirectory(tx), { limit: 10 }, f.samId),
  );
  expect(notice(item, plain.messages)).toBeUndefined();
  neutral(item, plain);
});
