import { randomUUID } from "node:crypto";
import { type AgentCard, type AgentCardStatus, Message } from "@ocw/contracts";
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AiMessage } from "@/components/ai-chat/ai-message";
import { api } from "@/lib/api";
import {
  launchCommand,
  onWorkCardFrame,
  resultCommand,
  workCardQuery,
  workCardSource,
} from "@/lib/card-queries";
import * as config from "@/lib/config";
import { getRuntimeConfig } from "@/lib/config";
import { queryKeys } from "@/lib/queries";
import { workSessionScope, wzKeys } from "@/lib/workzone-queries";
import { AgentCardView } from "./agent-card";
import { LaunchCardView, ResultCardView, ResultPreview, workSessionStatusWord } from "./work-session-card";

/**
 * 07.16-18 (D-12, PD-12, PD-20; E13): the live Work Zone card of a bot-started session in chat. The server composes
 * it (platform-owned, viewer-neutral fields only); the renderer reads only `workSessionCardOf(card)`, the status, its
 * label and the notices. A proposal card (with `approval`) and a bot's own `work_zone` card render as before.
 * Static markup in node, through the one card renderer (`AgentCardView`).
 */

const MESSAGE_ID = "01a11635-d6e7-7c87-9f17-b6b1dc048941";
const SESSION_ID = "0b8f5c2e-3a41-4d7e-9c55-7f1e2d3c4b5a";
const TWO_MIN_AGO = () => new Date(Date.now() - 2 * 60_000).toISOString();

function live(over: Partial<AgentCard> = {}, fields: Record<string, string> = {}): AgentCard {
  const values: Record<string, string> = {
    Runtime: "Claude Code",
    Project: "billing-api",
    Device: "billing-server",
    Model: "opus",
    Mode: "Ask first",
    Step: "Working · turn 1",
    Updated: TWO_MIN_AGO(),
    ...fields,
  };
  return {
    kind: "work_zone",
    title: "Work Zone · billing-api",
    fields: Object.entries(values).map(([label, value]) => ({ label, value })),
    status: "running",
    actions: [
      { kind: "open", label: "Open session", target: `/work-zone/${SESSION_ID}` },
      { kind: "follow", label: "Follow" },
    ],
    version: 1,
    decision: null,
    updatedAt: "2026-11-09T12:00:00.000Z",
    following: false,
    viewerCan: ["follow"],
    platformOwned: true,
    ...over,
  };
}

function render(card: AgentCard, summary = card.title): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <AgentCardView messageId={MESSAGE_ID} card={card} summary={summary} authorName="Atlas" />
    </QueryClientProvider>,
  );
}

const hrefs = (html: string) => [...html.matchAll(/\shref="([^"]*)"/g)].map((m) => m[1] ?? "");
const buttons = (html: string) =>
  [...html.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/g)].map((m) =>
    (m[1] ?? "").replace(/<[^>]+>/g, "").trim(),
  );
const factOf = (html: string, label: string) =>
  new RegExp(
    `<dt[^>]*>${label}</dt><dd[^>]*data-testid="wz-live-${label.toLowerCase()}"[^>]*>([\\s\\S]*?)</dd>`,
  )
    .exec(html)?.[1]
    ?.replace(/<[^>]+>/g, "")
    .trim();

describe("WorkSessionCard: the live card of a bot's session (D-12, PD-20)", () => {
  it("renders the runtime logo, the title, Working, the facts and Open session to the session", () => {
    const html = render(live());
    expect(html).toContain('data-testid="agent-card"');
    expect(html).toContain(`data-live-session="${SESSION_ID}"`);
    expect(html).toContain("<title>Claude Code</title>");
    expect(html).toContain(">Work Zone · billing-api<");
    expect(html).toContain('aria-label="Status: Working"');
    expect(html).toContain('data-status="running"');
    // The workspace made it, not the bot (07.6 R1).
    expect(html).toContain('data-testid="agent-card-workspace"');
    expect(html).toContain("Claude Code · Ask first");
    expect(factOf(html, "Device")).toBe("billing-server");
    expect(factOf(html, "Model")).toBe("opus");
    expect(factOf(html, "Step")).toBe("Working · turn 1");
    expect(factOf(html, "Updated")).toBe("2 minutes ago");
    expect(hrefs(html)).toEqual([`/work-zone/${SESSION_ID}`]);
    expect(html).toMatch(/<a[^>]*data-testid="agent-card-open"[^>]*>[\s\S]*Open session[\s\S]*<\/a>/);
    expect(buttons(html)).toEqual(["Follow"]);
    // No generic field list: Runtime, Project and Mode live in the header, not as facts.
    expect(html).not.toContain('data-testid="agent-card-fields"');
  });

  it("two columns from md, one below; a full-width 44 px Open and Follow on mobile; no raw colours", () => {
    const html = render(live());
    expect(html).toMatch(/data-testid="wz-live-facts"[^>]*class="[^"]*grid-cols-1[^"]*md:grid-cols-2/);
    const open = /<a[^>]*data-testid="agent-card-open"[^>]*class="([^"]*)"/.exec(html)?.[1] ?? "";
    expect(open).toContain("max-md:h-11");
    expect(open).toContain("max-md:w-full");
    const follow = /<button[^>]*data-testid="agent-card-follow"[^>]*class="([^"]*)"/.exec(html)?.[1] ?? "";
    expect(follow).toContain("max-md:h-11");
    expect(follow).toContain("max-md:w-full");
  });

  it("says each status in its own word: the server's label first", () => {
    const cases: Array<[AgentCardStatus, string | undefined, string]> = [
      ["running", undefined, "Working"],
      ["pending", "Approval", "Approval"],
      ["pending", "Offline", "Offline"],
      ["cancelled", "Stopped", "Stopped"],
      ["info", "Idle", "Idle"],
      ["succeeded", undefined, "Ended"],
      ["failed", undefined, "Failed"],
    ];
    for (const [status, statusLabel, word] of cases) {
      const html = render(live({ status, ...(statusLabel ? { statusLabel } : {}) }));
      expect(html, `${status}/${statusLabel}`).toContain(`aria-label="Status: ${word}"`);
      expect(workSessionStatusWord(status, statusLabel)).toBe(word);
    }
  });

  it("shows the Full access badge only when the mode is Full access", () => {
    expect(render(live())).not.toContain('data-testid="full-access-badge"');
    const full = render(live({}, { Mode: "Full access" }));
    expect(full).toContain('data-testid="full-access-badge"');
    expect(full).not.toContain("Claude Code · Full access");
  });

  it("a Codex session gets the Codex logo", () => {
    const html = render(live({}, { Runtime: "Codex" }));
    expect(html).toContain("<title>Codex</title>");
    expect(html).toContain("Codex · Ask first");
  });

  it("a card posted before the plain words keeps its stored mode word (07.22 D-11: history is not rewritten)", () => {
    const html = render(live({}, { Mode: "Supervised" }));
    expect(html).toContain("Claude Code · Supervised");
    expect(html).not.toContain("Ask first");
  });

  it("shows the server's notices and Following when followed", () => {
    const html = render(
      live({
        following: true,
        notices: [{ tone: "neutral", text: "Wake-up limit reached for today." }],
      }),
    );
    expect(html).toContain('data-testid="agent-card-notice"');
    expect(html).toContain("Wake-up limit reached for today.");
    expect(buttons(html)).toEqual(["Following"]);
  });

  it("renders no prompt, output or title text even when a field carries one (E13, T-07.16-18-02)", () => {
    const html = render(
      live({}, { Prompt: "SECRET-PROMPT fix invoices", Output: "SECRET-OUTPUT", Title: "SECRET-TITLE" }),
    );
    expect(html).not.toContain("SECRET-");
  });

  it("an unparseable Updated value is shown as it came", () => {
    expect(factOf(render(live({}, { Updated: "a moment ago" })), "Updated")).toBe("a moment ago");
  });
});

it("never offers a launch href, title or follow from an unverified platform projection", () => {
  const html = render(
    live({
      title: "Private launch",
      workCard: { kind: "launch", generation: MESSAGE_ID, sessionId: SESSION_ID, initiatorId: MESSAGE_ID },
    }),
  );
  expect(hrefs(html)).toEqual([]);
  expect(html).not.toContain("Private launch");
  expect(buttons(html)).not.toContain("Follow");
});

describe("AgentCardView dispatch: only live cards change (P4)", () => {
  it("a bot's own work_zone card (not platform-owned) renders as the generic card", () => {
    const html = render(live({ platformOwned: false }));
    expect(html).not.toContain("data-live-session");
    expect(html).toContain('data-testid="agent-card-fields"');
    expect(html).toMatch(/<dt[^>]*>Runtime<\/dt>/);
  });

  it("a platform card whose Open target is not a session renders as the generic card", () => {
    const html = render(
      live({
        actions: [
          { kind: "open", label: "Open", target: "/work-zone" },
          { kind: "follow", label: "Follow" },
        ],
      }),
    );
    expect(html).not.toContain("data-live-session");
    expect(html).toContain('data-testid="agent-card-fields"');
  });
});

const organizationId = randomUUID(),
  conversationId = randomUUID(),
  initiatorId = randomUUID(),
  generation = randomUUID();
const launch = live({
  title: "Private launch",
  statusLabel: "Running",
  fields: [
    { label: "Runtime", value: "Codex" },
    { label: "Host", value: "Build lab" },
    { label: "Progress", value: "Running · 1 queued" },
  ],
  workCard: { kind: "launch", generation, sessionId: SESSION_ID, initiatorId },
});
const notice = (card: AgentCard, threadId: string | null = null) =>
  Message.parse({
    id: MESSAGE_ID,
    organizationId,
    conversationId,
    threadId,
    card,
    seq: 7,
    authorKind: "system",
    authorId: null,
    body: "Work Zone update",
    status: "sent",
    mentions: [],
    replyCount: 0,
    lastReplyAt: null,
    clientKind: null,
    createdAt: "2026-12-17T13:00:00.000Z",
    editedAt: null,
  });
const origin = { messageId: MESSAGE_ID, generation, version: 1, revision: "a".repeat(64) };
const account = { organization: { id: organizationId }, user: { id: randomUUID() }, sessionId: randomUUID() };
const originUrl = `/api/v1/work-sessions/origins/${MESSAGE_ID}`;
const clients: QueryClient[] = [];
afterEach(() => {
  for (const qc of clients.splice(0)) qc.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function setup(kind: "channel" | "thread" | "ai", card = launch, item = artifact) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(qc);
  qc.setQueryData(queryKeys.me, account);
  const scope = workSessionScope(qc, SESSION_ID);
  const message = notice(card, kind === "thread" ? randomUUID() : null);
  const source = workCardSource(message, kind === "ai");
  if (!source) throw Error("Expected a bound source");
  const lookup =
    kind === "ai"
      ? `/api/v1/ai-chats/${conversationId}`
      : kind === "thread"
        ? `/api/v1/messages/${message.threadId}/thread`
        : `/api/v1/conversations/${conversationId}/messages?limit=50&around=${MESSAGE_ID}`;
  const root = { ...message, id: message.threadId, threadId: null, body: "Report" };
  const get = vi.spyOn(api, "get").mockImplementation(async (path) => {
    if (path === listUrl) return { items: [item] };
    if (path === lookup)
      return kind === "ai"
        ? { chat: { id: conversationId, archived: false }, messages: [message] }
        : kind === "thread"
          ? { root, replies: [message] }
          : { anchorId: MESSAGE_ID, messages: [message] };
    if (path === originUrl) return { card, origin };
    throw Error("Unexpected read");
  });
  const options = workCardQuery(qc, scope, source);
  return { qc, scope, message, source, root, lookup, get, options, read: () => qc.fetchQuery(options) };
}

describe("Platform launch notices", () => {
  it.each(["ai", "channel", "thread"] as const)(
    "opens only the live %s source and displays the human initiator",
    async (kind) => {
      const { qc, scope, message, source, read, get, lookup } = setup(kind);
      const initial = renderToStaticMarkup(
        <QueryClientProvider client={qc}>
          {kind === "ai" ? (
            <AiMessage message={message} text={message.body} />
          ) : (
            <AgentCardView
              messageId={message.id}
              card={launch}
              summary={message.body}
              workMessage={{ ...message, card: launch }}
            />
          )}
        </QueryClientProvider>,
      );
      expect(initial).toContain("Waiting for a connection");
      expect(initial).not.toContain(launch.title);
      expect(hrefs(initial)).toEqual([]);
      const snapshot = await read();
      expect(get.mock.calls.map((call) => call[0])).toEqual([lookup, originUrl]);
      const markup = renderToStaticMarkup(
        <LaunchCardView card={snapshot.card} initiator="Marie" busy={false} command={vi.fn()} />,
      );
      for (const label of [
        "Started by",
        "Marie",
        "Codex",
        "Build lab",
        "Running · 1 queued",
        "Private launch",
      ])
        expect(markup).toContain(label);
      expect(hrefs(markup)).toEqual([]);
      expect(buttons(markup)).toEqual(["Open session", "Follow"]);
      const navigate = vi.fn();
      const target = `/work-zone/${SESSION_ID}`;
      const open = vi.spyOn(api, "post").mockResolvedValue({ sessionId: SESSION_ID, target });
      await launchCommand(qc, scope, source, snapshot, "open", new AbortController().signal, navigate);
      expect(open).toHaveBeenCalledExactlyOnceWith(
        `${originUrl}/open`,
        expect.objectContaining({ body: { origin } }),
      );
      expect(navigate).toHaveBeenCalledExactlyOnceWith(target);
    },
  );
  it.each([true, false])(
    "changes actual session following to %s and refreshes both surfaces",
    async (following) => {
      const { qc, scope, source, read, options } = setup("channel", { ...launch, following: !following });
      const snapshot = await read();
      const key = wzKeys.session(SESSION_ID);
      qc.setQueryData(key, { following: !following });
      const mutate = vi
        .spyOn(api, following ? "put" : "del")
        .mockResolvedValue({ sessionId: SESSION_ID, following });
      const markup = renderToStaticMarkup(
        <LaunchCardView card={snapshot.card} initiator="Marie" busy command={vi.fn()} />,
      );
      expect(markup.match(/\sdisabled=""/g)).toHaveLength(2);
      expect(buttons(markup)).toContain(following ? "Follow" : "Unfollow");
      await launchCommand(
        qc,
        scope,
        source,
        snapshot,
        following ? "follow" : "unfollow",
        new AbortController().signal,
        vi.fn(),
      );
      expect(mutate).toHaveBeenCalledExactlyOnceWith(
        `/api/v1/work-sessions/${SESSION_ID}/follow`,
        expect.objectContaining({ body: { origin } }),
      );
      expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
      expect(qc.getQueryData(options.queryKey)).toBeUndefined();
    },
  );
  it("refuses an inexact conversation, root, viewer, actor or source generation", async () => {
    const { qc, root, message, read, get } = setup("thread");
    expect(workCardSource({ ...message, authorId: initiatorId })).toBeNull();
    expect(workCardSource({ ...message, deletedAt: message.createdAt })).toBeNull();
    expect(workCardSource(message, true)).toBeNull();
    for (const wrong of [
      { ...root, id: randomUUID() },
      { ...root, conversationId: randomUUID() },
      { ...root, deletedAt: message.createdAt },
    ]) {
      get.mockResolvedValueOnce({ root: wrong, replies: [message] });
      await expect(read()).rejects.toThrow("unavailable");
    }
    get.mockResolvedValueOnce({ root, replies: [{ ...message, threadId: randomUUID() }] });
    await expect(read()).rejects.toThrow("unavailable");
    get
      .mockResolvedValueOnce({ root, replies: [message] })
      .mockResolvedValueOnce({ card: launch, origin: { ...origin, generation: randomUUID() } });
    await expect(read()).rejects.toThrow();
    qc.setQueryData(queryKeys.me, { ...account, user: { id: randomUUID() } });
    await expect(read()).rejects.toThrow("unavailable");
  });
  it("does not navigate on denial, wrong destination or a stale revision and permits a current retry", async () => {
    const { qc, scope, source, read } = setup("ai");
    const snapshot = await read();
    const navigate = vi.fn();
    const open = () =>
      launchCommand(qc, scope, source, snapshot, "open", new AbortController().signal, navigate);
    const other = randomUUID();
    vi.spyOn(api, "post")
      .mockRejectedValueOnce(Error("stale revision"))
      .mockResolvedValueOnce({ sessionId: other, target: `/work-zone/${other}` })
      .mockResolvedValueOnce({ sessionId: SESSION_ID, target: `/work-zone/${SESSION_ID}` });
    await expect(open()).rejects.toThrow();
    await expect(open()).rejects.toThrow();
    expect(navigate).not.toHaveBeenCalled();
    await open();
    expect(navigate).toHaveBeenCalledTimes(1);
  });
});

const listUrl = `/api/v1/work-sessions/${SESSION_ID}/artifacts`;
const artifact = {
  artifactId: randomUUID(),
  version: 4,
  filename: "Report.md",
  contentType: "text/markdown" as const,
  sizeBytes: 6,
  publishedAt: launch.updatedAt,
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  canDownload: true,
  canShare: false,
};
const result: AgentCard = {
  kind: "artifact",
  title: artifact.filename,
  version: 1,
  decision: null,
  status: "succeeded",
  updatedAt: artifact.publishedAt,
  platformOwned: true,
  actions: [],
  fields: [{ label: "Size", value: "6 bytes" }],
  workCard: {
    kind: "result",
    generation,
    sessionId: SESSION_ID,
    initiatorId,
    artifactId: artifact.artifactId,
    artifactVersion: artifact.version,
  },
};
it("requires both a fresh AI result projection and the live file revision before offering an action", async () => {
  const { read, get, lookup } = setup("ai", result);
  const post = vi.spyOn(api, "post");
  expect(render(result)).not.toContain(artifact.filename);
  const snapshot = await read();
  expect(snapshot).toMatchObject({ kind: "result", item: artifact });
  expect(get.mock.calls.map((call) => call[0])).toEqual([lookup, listUrl]);
  expect(post).not.toHaveBeenCalled();
});

it("keeps the live result after a dismissed native dialog and allows the next save", async () => {
  const { qc, scope, source, read, options } = setup("ai", result);
  const stop = new QueryObserver(qc, options).subscribe(() => {});
  const snapshot = await read();
  if (snapshot.kind !== "result") throw Error("Expected result");
  const request = vi.fn();
  vi.spyOn(config, "getRuntimeConfig").mockReturnValue({
    apiUrl: "ocw-app://workspace",
    wsUrl: "ocw-app://workspace/ws",
    workspace: {
      viewer: { sessionId: account.sessionId, organizationId, userId: account.user.id },
      request,
      subscribe: vi.fn(),
      socket: vi.fn(),
    },
  });
  for (const status of [205, 200]) {
    request
      .mockResolvedValueOnce({ status: 200, data: { type: "application/octet-stream", noStore: true } })
      .mockResolvedValueOnce({ status, data: null });
    expect(
      await resultCommand(qc, scope, source, snapshot, "download", new AbortController().signal),
    ).toBeUndefined();
    expect(qc.getQueryData(options.queryKey)).toBe(snapshot);
  }
  expect(request.mock.calls.map(([step]) => step.body.op)).toEqual(["open", "save", "open", "save"]);
  stop();
});

it("returns literal text from an escaped result excerpt without decoding nested references", async () => {
  const { qc, scope, source, read } = setup(
    "ai",
    { ...result, fields: [{ label: "Size", value: "240 bytes" }] },
    { ...artifact, sizeBytes: 240 },
  );
  const snapshot = await read();
  if (snapshot.kind !== "result") throw Error("Expected result");
  const url = `/api/v1/work-artifacts/redeem?token=${"a".repeat(64)}`;
  vi.spyOn(api, "post").mockResolvedValue({ url, expiresAt: new Date(Date.now() + 20000).toISOString() });
  const content = "&lt;report&gt; &amp; &quot;yes&quot; &#39;no&#39; &amp;lt; &amp;amp;\n…";
  const response = new Response(content, {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "content-length": String(new TextEncoder().encode(content).length),
      "content-disposition": "inline",
      "cache-control": "private, no-store",
    },
  });
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    Object.defineProperty(response, "url", { value: getRuntimeConfig().apiUrl + url }),
  );
  const text = await resultCommand(qc, scope, source, snapshot, "preview", new AbortController().signal);
  expect(text).toBe(`<report> & "yes" 'no' &lt; &amp;\n…`);
  if (text === undefined) throw Error("Expected a preview");
  const html = renderToStaticMarkup(<ResultPreview text={text} />);
  expect(html).toContain("&lt;report&gt; &amp; &quot;yes&quot; &#x27;no&#x27; &amp;lt; &amp;amp;");
  expect(html).not.toMatch(/<report>|&amp;lt;report/);
});

it.each(["preview", "download"] as const)(
  "authorizes the exact %s without a chat link, attachment or AI message",
  async (action) => {
    const { qc, scope, source, read, get, lookup } = setup("ai", result);
    const snapshot = await read();
    if (snapshot.kind !== "result") throw Error("Expected result");
    const html = renderToStaticMarkup(<ResultCardView item={snapshot.item} busy={false} run={vi.fn()} />);
    expect(buttons(html)).toEqual(["Preview", "Download"]);
    expect(html).not.toMatch(/href=|<iframe|<img|blob:|token=|<b>abc/);
    const path = `/api/v1/work-artifacts/redeem?token=${"a".repeat(64)}`;
    const post = vi
      .spyOn(api, "post")
      .mockResolvedValue({ url: path, expiresAt: new Date(Date.now() + 20_000).toISOString() });
    const content = "<b>abc";
    const url = getRuntimeConfig().apiUrl + path;
    const preview = action === "preview";
    const response = new Response(content, {
      headers: {
        "content-type": preview ? "text/plain; charset=utf-8" : "application/octet-stream",
        "content-disposition": preview ? "inline" : "attachment; filename=Report.md",
        "content-length": "6",
        "cache-control": "private, no-store",
      },
    });
    const fetcher = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Object.defineProperty(response, "url", { value: url }));
    const anchor = { click: vi.fn(), remove: vi.fn(), href: "", download: "", rel: "" };
    vi.stubGlobal("document", { body: { append: vi.fn() }, createElement: () => anchor });
    const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:temporary");
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const click = new AbortController();
    const text = await resultCommand(qc, scope, source, snapshot, action, click.signal);
    expect(text).toBe(preview ? content : undefined);
    expect(get.mock.calls.map((call) => call[0])).toEqual([lookup, listUrl, lookup, listUrl]);
    expect(post).toHaveBeenCalledExactlyOnceWith(
      `${listUrl}/${artifact.artifactId}/links`,
      expect.objectContaining({
        body: { action, version: artifact.version, origin: { messageId: MESSAGE_ID, generation } },
      }),
    );
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(
      url,
      expect.objectContaining({ cache: "no-store", redirect: "error" }),
    );
    expect(anchor.click).toHaveBeenCalledTimes(preview ? 0 : 1);
    if (!preview) {
      const blob = create.mock.calls[0]![0] as Blob;
      expect(await blob.text()).toBe(content);
      click.abort();
      expect(revoke).toHaveBeenCalledWith("blob:temporary");
    }
    expect(
      JSON.stringify(
        qc
          .getQueryCache()
          .getAll()
          .map((q) => q.state.data),
      ),
    ).not.toMatch(/<b>abc|token=|blob:/);
  },
);
it("checks an independent download decision, file grant and result source before minting a link", async () => {
  const { qc, scope, source, read, get, root, message } = setup("thread", result);
  const snapshot = await read();
  if (snapshot.kind !== "result") throw Error("Expected result");
  const post = vi.spyOn(api, "post");
  const run = () => resultCommand(qc, scope, source, snapshot, "download", new AbortController().signal);
  const visible = { root, replies: [message] };
  const viewOnly = { ...artifact, canDownload: false };
  const html = renderToStaticMarkup(<ResultCardView item={viewOnly} busy={false} run={vi.fn()} />);
  expect(buttons(html)).toEqual(["Preview"]);
  expect(html).toContain("separate permission");
  for (const items of [
    [],
    [viewOnly],
    [{ ...artifact, version: 5 }],
    [{ ...artifact, filename: "Other.md" }],
    [artifact, artifact],
  ]) {
    get.mockResolvedValueOnce(visible).mockResolvedValueOnce({ items });
    await expect(run()).rejects.toThrow();
  }
  get.mockResolvedValueOnce({ root, replies: [{ ...message, card: undefined }] });
  await expect(run()).rejects.toThrow();
  get.mockResolvedValueOnce({ root: { ...root, deletedAt: root.createdAt }, replies: [message] });
  await expect(run()).rejects.toThrow();
  expect(post).not.toHaveBeenCalled();
});

it("aborts a previously issued result link before a late answer can reach the download", async () => {
  const { qc, scope, source, read } = setup("channel", result);
  const snapshot = await read();
  if (snapshot.kind !== "result") throw Error("Expected result");
  const pending = Promise.withResolvers<unknown>();
  const post = vi.spyOn(api, "post").mockReturnValue(pending.promise);
  const fetcher = vi.spyOn(globalThis, "fetch").mockRejectedValue(Error("No download expected"));
  const action = resultCommand(qc, scope, source, snapshot, "download", new AbortController().signal);
  await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  onWorkCardFrame(qc, {
    op: "ev",
    seq: 7,
    topic: `ws:${SESSION_ID}`,
    type: "work_session.access_changed",
    data: { sessionId: SESSION_ID },
  });
  expect(post.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  pending.resolve({
    url: `/api/v1/work-artifacts/redeem?token=${"a".repeat(64)}`,
    expiresAt: new Date(Date.now() + 20_000).toISOString(),
  });
  await expect(action).rejects.toThrow();
  expect(fetcher).not.toHaveBeenCalled();
  expect(
    JSON.stringify(
      qc
        .getQueryCache()
        .getAll()
        .map((q) => q.state.data),
    ),
  ).not.toMatch(/Report\.md|token=/);
});
