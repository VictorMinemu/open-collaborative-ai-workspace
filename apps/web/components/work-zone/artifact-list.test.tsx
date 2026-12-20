import { randomUUID } from "node:crypto";
import { ChannelSummary, Message, type SessionArtifactItem } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import * as controls from "@/components/ui/button";
import { ApiRequestError, api } from "@/lib/api";
import { getRuntimeConfig } from "@/lib/config";
import * as artifacts from "@/lib/session-artifacts";
import { ArtifactList, handlePreviewKey, ResultConfirmation } from "./artifact-list";
import { FilesPanel } from "./files-panel";

const reader = randomUUID();
const scope = {
  id: randomUUID(),
  viewer: reader,
  generation: 1,
  login: 1,
  current: () => true,
  signal: new AbortController().signal,
};
const item: SessionArtifactItem = {
  artifactId: randomUUID(),
  version: 1,
  filename: "Meeting notes.md",
  sizeBytes: 25,
  contentType: "text/markdown",
  publishedAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 6e5).toISOString(),
  canDownload: false,
  canShare: false,
};
afterEach(() => {
  vi.restoreAllMocks();
});
function files(view: artifacts.ArtifactSnapshot) {
  const publish = vi.fn(async () => {});
  vi.spyOn(artifacts, "useSessionArtifacts").mockReturnValue({
    view,
    publish,
    reviewResult: vi.fn(),
    refresh: vi.fn(async () => {}),
    change: vi.fn(async () => {}),
    access: vi.fn(async () => {}),
    hide: vi.fn(),
  });
  const html = renderToStaticMarkup(
    <FilesPanel
      scope={scope}
      userId={reader}
      canMention={false}
      canPublish={false}
      artifacts
      online={false}
    />,
  );
  expect(publish).not.toHaveBeenCalled();
  return html;
}
it("shows a published file with Preview alone when host search and download are unavailable", () => {
  const html = files({ status: "ready", participants: [], items: [item] });
  expect(html).toContain("Host offline");
  expect(html).toContain(item.filename);
  expect(html).toContain("Preview");
  expect(html).toContain("25 bytes");
  expect(html).toContain("Expires");
  expect(html).toMatch(/download.*permission|permission.*download/i);
  expect(html).not.toMatch(/>Download<|Manage access|Search files|Share file|href=|src=|<iframe/i);
});

it("separates download permission and renders plain text only for the exact loaded item", () => {
  const allowed = { ...item, canDownload: true };
  const text = "<img src=x onerror=alert(1)> & [text](https://outside.invalid)";
  const html = files({
    status: "ready",
    participants: [],
    items: [allowed],
    preview: { item: allowed, text },
  });
  expect(html).toContain("Download");
  expect(html).toContain("Close preview");
  expect(html).toContain("&lt;img");
  expect(html).toContain('aria-expanded="true"');
  expect(html).not.toMatch(/<img|<iframe|<a |<script|href=/);
  expect(
    files({
      status: "ready",
      participants: [],
      items: [allowed],
      preview: { item: { ...allowed, version: 2 }, text },
    }),
  ).not.toContain("&lt;img");
});

it("renders an authenticated excerpt as plain text with one layer of escaping", async () => {
  const file = { ...item, sizeBytes: 240 };
  const url = `/api/v1/work-artifacts/redeem?token=${"a".repeat(64)}`;
  const escaped = "&lt;report&gt; &amp; &quot;yes&quot; &#39;no&#39; &amp;lt; &amp;amp;\n…";
  const response = new Response(escaped, {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "content-length": String(new TextEncoder().encode(escaped).length),
      "content-disposition": "inline",
      "cache-control": "private, no-store",
    },
  });
  vi.spyOn(api, "post").mockResolvedValue({ url, expiresAt: new Date(Date.now() + 20000).toISOString() });
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    Object.defineProperty(response, "url", { value: getRuntimeConfig().apiUrl + url }),
  );
  const text = await artifacts.readSessionArtifact(scope, file, "preview", new AbortController().signal);
  if (typeof text !== "string") throw Error("Expected a preview");
  const html = files({ status: "ready", participants: [], items: [file], preview: { item: file, text } });
  expect(html).toContain("&lt;report&gt; &amp; &quot;yes&quot; &#x27;no&#x27; &amp;lt; &amp;amp;");
  expect(html).not.toMatch(/<report>|&amp;lt;report/);
});

it("clears stale rows while checking access, on failure, on denial and after expiry", () => {
  for (const [status, expected] of [
    ["loading", "Loading"],
    ["failed", "Retry"],
    ["unavailable", "unavailable"],
  ] as const) {
    const html = files({ status, items: [item], participants: [], preview: { item, text: "private text" } });
    expect(html).toContain(expected);
    expect(html).not.toMatch(/Meeting notes|private text|Preview|Download/);
  }
  const expired = { ...item, expiresAt: new Date(0).toISOString() };
  expect(files({ status: "ready", participants: [], items: [expired] })).toContain("No files shared");
  expect(files({ status: "ready", participants: [], items: [], policy: { mode: "disabled" } })).toContain(
    "storage is disabled",
  );
  expect(files({ status: "ready", participants: [], items: [], policy: { mode: "unavailable" } })).toContain(
    "storage is unavailable",
  );
});

it("closes just the preview on Escape and returns focus to the triggering button", () => {
  const event = { key: "Enter", preventDefault: vi.fn(), stopPropagation: vi.fn() };
  const close = vi.fn(),
    trigger = { focus: vi.fn() };
  handlePreviewKey(event, close, trigger);
  expect(close).not.toHaveBeenCalled();
  handlePreviewKey({ ...event, key: "Escape" }, close, trigger);
  expect(event.stopPropagation).toHaveBeenCalledOnce();
  expect(event.preventDefault).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
  expect(trigger.focus).toHaveBeenCalledOnce();
});

it("offers Post result only on committed publisher revisions and the original AI chat only when projected", () => {
  const aiOrigin = { conversationId: randomUUID(), messageId: randomUUID(), generation: randomUUID() };
  const html = (entry: SessionArtifactItem) => files({ status: "ready", participants: [], items: [entry] });
  expect(html(item)).not.toContain("Post result");
  expect(html({ ...item, aiOrigin })).not.toContain("Return to original AI chat");
  const publisher = { ...item, canShare: true, resultPosted: false };
  const posted = html({ ...item, canShare: false, resultPosted: true });
  expect(posted).toContain("Result posted");
  expect(posted).not.toMatch(/Manage access|Post result/);
  expect(html(publisher)).toContain("Post result");
  expect(html(publisher)).not.toContain("Return to original AI chat");
  expect(html({ ...publisher, aiOrigin })).toContain("Return to original AI chat");
  expect(html({ ...publisher, aiOrigin, expiresAt: new Date(0).toISOString() })).not.toContain("Post result");
});

const channel = ChannelSummary.parse({
  id: randomUUID(),
  organizationId: randomUUID(),
  kind: "channel",
  name: "Team <billing>",
  slug: "team",
  topic: null,
  visibility: "private",
  parentConversationId: null,
  rootMessageId: null,
  createdBy: null,
  archivedAt: null,
  createdAt: item.publishedAt,
  isMember: true,
  memberCount: 2,
  latestMessageSeq: 1,
  lastReadSeq: 0,
  lastMessageAt: null,
  isDefault: false,
  viewerCan: ["channel.post"],
  layout: "text",
});
const root = Message.parse({
  id: randomUUID(),
  conversationId: channel.id,
  organizationId: channel.organizationId,
  threadId: null,
  seq: 3,
  authorKind: "user",
  authorId: reader,
  body: "Review this",
  status: "sent",
  mentions: [],
  replyCount: 1,
  lastReplyAt: null,
  clientKind: null,
  createdAt: item.publishedAt,
  editedAt: null,
});
const aiOrigin = { conversationId: randomUUID(), messageId: randomUUID(), generation: randomUUID() };
const published = { ...item, canShare: true, aiOrigin, resultPosted: false };
const posted = { messageId: randomUUID(), generation: randomUUID() };
const channelTarget = { kind: "channel" as const, channel };
const threadTarget = { ...channelTarget, root };
const original = { kind: "ai_origin" as const };
async function publisher() {
  const current = { item: published, channel, root };
  const get = vi.spyOn(api, "get").mockImplementation(async (path) => {
    if (path === `/api/v1/channels/${channel.id}`) return current.channel;
    if (path === `/api/v1/messages/${root.id}/thread`) return { root: current.root };
    if (path === `/api/v1/work-sessions/${scope.id}/artifacts?sharing=true`) return { items: [current.item] };
    throw Error("Unexpected GET");
  });
  const post = vi.spyOn(api, "post").mockResolvedValue(posted);
  const store = artifacts.createSessionArtifacts(scope, reader);
  store.open();
  await vi.waitFor(() => expect(store.read().items).toHaveLength(1));
  const select = (target: artifacts.ResultTarget) => store.reviewResult(current.item, target);
  return { current, get, post, store, select };
}
it.each([0, 1])("keeps a single actionable review when switching files (click detail %i)", async (detail) => {
  const second = { ...published, artifactId: randomUUID(), filename: "Another report.md" };
  const get = vi.spyOn(api, "get").mockResolvedValue({ items: [published, second] });
  const post = vi.spyOn(api, "post").mockResolvedValue(posted);
  const buttons = vi.spyOn(controls, "Button");
  const store = artifacts.createSessionArtifacts(scope, reader);
  const close = store.open();
  const render = () => {
    buttons.mockClear();
    return renderToStaticMarkup(<ArtifactList {...store} view={store.read()} />);
  };
  const press = (label: string, index = 0) => {
    const props = buttons.mock.calls.filter(([p]) => p.children === label)[index]?.[0];
    if (!props?.onClick || props.disabled) throw Error(`Missing enabled ${label}`);
    Reflect.apply(props.onClick, undefined, [{ currentTarget: { focus: vi.fn() }, detail }]);
  };
  try {
    await vi.waitFor(() => expect(store.read().items).toHaveLength(2));
    render();
    press("Return to original AI chat");
    expect(render().match(/Confirm post/g)).toHaveLength(1);
    press("Return to original AI chat", 1);
    const current = render();
    expect(current.match(/Confirm post/g)).toHaveLength(1);
    expect(current.split('aria-label="Post a result"')[1]).toContain(second.filename);
    press("Cancel");
    expect(render()).not.toContain("Confirm post");
    expect(post).not.toHaveBeenCalled();
    press("Return to original AI chat");
    render();
    press("Confirm post");
    await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
    expect(post.mock.calls[0]?.[0]).toContain(published.artifactId);
    expect(get).toHaveBeenCalledTimes(3);
  } finally {
    close();
  }
});

it.each(["before", "during"])(
  "refreshes the posted state when another client finishes %s confirmation",
  async (when) => {
    const { store, post, current, select } = await publisher();
    try {
      const ticket = select(original)!;
      const completed = { ...published, resultPosted: true };
      if (when === "before") current.item = completed;
      else
        post.mockImplementationOnce(async () => {
          current.item = completed;
          throw new ApiRequestError(404, "not_found", "Unavailable");
        });
      await ticket.confirm();
      expect(post).toHaveBeenCalledTimes(when === "before" ? 0 : 1);
      expect(store.read().notice).toMatch(/already posted/i);
      expect(select(original)).toBeNull();
      expect(select(channelTarget)).toBeNull();
      const html = files({
        ...store.read(),
        notice: undefined,
        participants: [{ userId: randomUUID(), name: "A" }],
        items: [{ ...completed, shares: [] }],
      });
      expect(html).toContain("Result posted");
      expect(html).toContain("Manage access");
      expect(html).not.toMatch(/Post result|Return to original AI chat/);
    } finally {
      store.close();
    }
  },
);

it.each([channelTarget, threadTarget, original])(
  "confirms exactly one checked destination %j without using the composer",
  async (target) => {
    const { store, select, post } = await publisher();
    try {
      const review = select(target);
      if (!review) throw Error("Missing review");
      expect(post).not.toHaveBeenCalled();
      const view = renderToStaticMarkup(
        <ResultConfirmation review={review} pending={false} onConfirm={vi.fn()} />,
      );
      expect(view).toContain("Existing file permissions still apply");
      expect(view).toContain("version 1");
      expect(view).toContain(item.filename);
      expect(view).toContain(target.kind === "channel" ? channel.id : aiOrigin.conversationId);
      if (target.kind === "channel") expect(view).toContain("&lt;billing&gt;");
      if ("root" in target) expect(view).toContain(root.id);
      await Promise.all([review.confirm(), review.confirm()]);
      const destination =
        target.kind === "ai_origin"
          ? original
          : "root" in target
            ? { kind: "thread", conversationId: channel.id, threadRootId: root.id }
            : { kind: "channel", conversationId: channel.id };
      expect(post).toHaveBeenCalledExactlyOnceWith(
        `/api/v1/work-sessions/${scope.id}/artifacts/${item.artifactId}/result`,
        expect.objectContaining({
          body: { operationId: expect.any(String), expectedArtifactVersion: 1, destination },
        }),
      );
      expect(store.read().notice).toContain("Result posted");
    } finally {
      store.close();
    }
  },
);
it("requires a new confirmation on cancel, reopen, changed destination, generation or permission loss", async () => {
  const { store, current, post, select } = await publisher();
  try {
    const cancelled = select(original)!;
    cancelled.cancel();
    await cancelled.confirm();
    const reopened = select(original)!;
    const replacement = select(channelTarget)!;
    await reopened.confirm();
    replacement.cancel();
    await replacement.confirm();
    expect(select({ ...channelTarget, channel: { ...channel, isMember: false } })).toBeNull();
    expect(select({ ...channelTarget, channel: { ...channel, viewerCan: [] } })).toBeNull();
    expect(select({ ...threadTarget, root: { ...root, threadId: randomUUID() } })).toBeNull();
    const prior = select(threadTarget)!;
    await store.refresh();
    await prior.confirm();
    const moved = select(threadTarget)!;
    current.root = { ...root, id: randomUUID() };
    await moved.confirm();
    const refused = select(channelTarget)!;
    current.channel = { ...channel, viewerCan: [] };
    await refused.confirm();
    const old = select(original)!;
    current.item = { ...published, version: 2 };
    await old.confirm();
    const lost = select(original)!;
    current.item = { ...current.item, aiOrigin: { ...aiOrigin, generation: randomUUID() } };
    await lost.confirm();
    const stopped = select(original)!;
    current.item = { ...current.item, canShare: false };
    await stopped.confirm();
    expect(select(original)).toBeNull();
    expect(post).not.toHaveBeenCalled();
  } finally {
    store.close();
  }
});
it("reuses the exact result operation after a lost answer and never silently resends", async () => {
  const { store, post, select } = await publisher();
  try {
    post.mockRejectedValueOnce(Error("interrupted"));
    await select(original)!.confirm();
    expect(store.read().notice).toContain("retry");
    expect(post).toHaveBeenCalledTimes(1);
    await select(original)!.confirm();
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[0]![1]?.body).toEqual(post.mock.calls[1]![1]?.body);
  } finally {
    store.close();
  }
});
