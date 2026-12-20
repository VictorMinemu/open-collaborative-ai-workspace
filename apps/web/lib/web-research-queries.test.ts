import { DEFAULT_RESEARCH_LIMITS, type WebResearchSettingsView } from "@ocw/contracts";
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { type ComponentType, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CONFLICT_NOTICE } from "@/components/sandbox/settings/limits-form";
import {
  reindexError,
  SearchSettingsContainer,
} from "@/components/settings/search/search-settings-container";
import { changeNotice, WebSearchContainer } from "@/components/settings/web-search/web-search-container";
import { ApiRequestError } from "./api";
import { reindexMutation, searchSettingsKey, searchSettingsQuery } from "./search-settings-queries";
import {
  patchWebResearchMutation,
  spanishCheckQuery,
  startSpanishCheckMutation,
  webResearchKeys,
  webResearchSettingsQuery,
} from "./web-research-queries";

const gate = vi.hoisted(() => ({ pending: false, permissions: ["bot.manage"] as string[] }));
vi.mock("@/lib/permissions", () => ({
  usePermissions: () => ({ isPending: gate.pending, data: { permissions: gate.permissions } }),
}));
const render = (client: QueryClient, component: ComponentType = WebSearchContainer) =>
  renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(component)));
const order = { quick_fact: [], news: [], code: [], legal_es: [], research: [], general: [] };
const view: WebResearchSettingsView = {
  version: 7,
  off: false,
  directOff: false,
  botHostedSearch: "off",
  firstEngine: "duckduckgo",
  summary: { searches: 12, answeredPct: 90, failing: 0 },
  providers: [
    {
      id: "wikipedia",
      label: "Wikipedia",
      layer: "direct",
      serves: ["quick_fact"],
      enabled: true,
      toggleable: true,
      state: "working",
      health: { calls: 1, answered: 1, blocked: 0, errors: 0, empty: 0 },
    },
  ],
  order: { learned: order, default: order },
  research: { limits: DEFAULT_RESEARCH_LIMITS, maxima: DEFAULT_RESEARCH_LIMITS },
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
afterEach(() => {
  vi.unstubAllGlobals();
  gate.pending = false;
  gate.permissions = ["bot.manage"];
});

describe("Web search settings", () => {
  it("loads the versioned R5 settings, validates the response and refreshes every minute", async () => {
    const client = new QueryClient();
    const fetch = vi.fn(async (_input: string, _init: RequestInit) => json(view));
    vi.stubGlobal("fetch", fetch);
    const options = webResearchSettingsQuery();
    expect(await client.fetchQuery(options)).toEqual(view);
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0]?.[0]).toMatch(/\/api\/v1\/web-research\/settings$/);
    expect(fetch.mock.calls[0]?.[1]?.method).toBe("GET");
    expect(options.refetchInterval).toBe(60_000);
    client.clear();
  });
});

const patch = { version: view.version, providers: { wikipedia: false } };
const latest = { state: "never" as const, startedBy: null, total: 50 as const };

function seeded() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  client.setQueryData(webResearchKeys.settings, view);
  client.setQueryData(webResearchKeys.latest, latest);
  return client;
}
it("does not expose cached settings to a viewer without bot.manage", () => {
  const client = seeded();
  expect(render(client)).toContain("web-search-settings");
  gate.permissions = ["provider.manage"];
  const denied = render(client);
  expect(denied).toContain("You can&#x27;t manage web search");
  expect(denied).not.toContain("web-search-settings");
  gate.pending = true;
  expect(render(client)).toContain("web-search-loading");
  expect(render(client).match(/data-slot="skeleton"/g)).toHaveLength(3);
  client.clear();
});
it.each([
  [403, "You can&#x27;t manage web search"],
  [0, "server-unreachable"],
  [500, "Couldn&#x27;t load web search settings."],
] as const)("shows the settings page error for %i", async (status, text) => {
  const client = new QueryClient({ defaultOptions: { queries: { retryOnMount: false, retry: false } } });
  await client
    .fetchQuery({
      queryKey: webResearchKeys.settings,
      queryFn: () => Promise.reject(new ApiRequestError(status, "error", "untrusted cause")),
    })
    .catch(() => {});
  const html = render(client);
  expect(html).toContain(text);
  expect(html).not.toContain("untrusted cause");
  if (status !== 403) expect(html).toContain("Try again");
  client.clear();
});

it("PATCHes exactly the version and one switch, pending only on that row until the server answers", async () => {
  const client = seeded();
  const request = Promise.withResolvers<Response>();
  const sent = Promise.withResolvers<RequestInit>();
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    expect(url).toMatch(/\/api\/v1\/web-research\/settings$/);
    sent.resolve(init);
    return request.promise;
  });
  const task = client.getMutationCache().build(client, patchWebResearchMutation(client)).execute(patch);
  const options = await sent.promise;
  expect(options.method).toBe("PATCH");
  expect(JSON.parse(String(options.body))).toEqual(patch);
  expect(client.getQueryData(webResearchKeys.settings)).toEqual(view);
  const html = render(client);
  const toggle = html.match(/<[^>]*role="switch"[^>]*aria-label="Wikipedia"[^>]*>/)?.[0];
  expect(toggle).toContain('aria-busy="true"');
  expect(toggle).toContain('aria-checked="true"');
  expect(html.match(/aria-busy="true"/g)).toHaveLength(1);
  const updated = {
    ...view,
    version: 8,
    providers: view.providers.map((p) => ({ ...p, enabled: false, state: "off" })),
  };
  request.resolve(json(updated));
  await task;
  expect(client.getQueryData(webResearchKeys.settings)).toEqual(updated);
  expect(render(client)).not.toContain('aria-busy="true"');
  expect(changeNotice(view, patch)).toBe("Wikipedia is off. Bots and AI chats skip it.");
  client.clear();
});

it("keeps the saved policy on rejection and never renders a raw backend error", async () => {
  const client = seeded();
  vi.stubGlobal("fetch", async () =>
    json({ error: { code: "last_provider", message: "untrusted cause" } }, 422),
  );
  const mutation = client.getMutationCache().build(client, patchWebResearchMutation(client));
  await expect(mutation.execute(patch)).rejects.toMatchObject({ status: 422 });
  expect(changeNotice(view, patch, mutation.state.error)).toContain("Keep at least one provider on.");
  expect(changeNotice(view, patch, new Error("untrusted cause"))).toBe(
    "Couldn't change Wikipedia. Try again.",
  );
  expect(client.getQueryData(webResearchKeys.settings)).toEqual(view);
  client.clear();
});
it("reloads a stale version with the shared conflict notice and never retries the write", async () => {
  const client = seeded();
  const next = { ...view, version: 9 };
  const fetch = vi.fn(async (_: string, init: RequestInit) =>
    init.method === "PATCH" ? json({ error: { code: "conflict", message: "version" } }, 409) : json(next),
  );
  vi.stubGlobal("fetch", fetch);
  const observer = new QueryObserver(client, { ...webResearchSettingsQuery(), staleTime: Infinity });
  const release = observer.subscribe(() => {});
  const mutation = client.getMutationCache().build(client, patchWebResearchMutation(client));
  await expect(mutation.execute(patch)).rejects.toMatchObject({ status: 409 });
  expect(changeNotice(view, patch, mutation.state.error)).toBe(CONFLICT_NOTICE);
  expect(fetch.mock.calls.map((c) => c[1].method)).toEqual(["PATCH", "GET"]);
  expect(client.getQueryData(webResearchKeys.settings)).toEqual(next);
  release();
  client.clear();
});

it("does not overwrite a newer view with a delayed successful save", async () => {
  const client = seeded();
  const current = { ...view, version: 9, firstEngine: "searxng" };
  client.setQueryData(webResearchKeys.settings, current);
  vi.stubGlobal("fetch", async () => json({ ...view, version: 8 }));
  await client.getMutationCache().build(client, patchWebResearchMutation(client)).execute(patch);
  expect(client.getQueryData(webResearchKeys.settings)).toEqual(current);
  client.clear();
});

it("only polls a running Spanish check every two seconds and starts one explicitly", async () => {
  const client = seeded();
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push(`${init.method} ${new URL(url).pathname}`);
    return init.method === "POST"
      ? json({ runId: "00000000-0000-4000-8000-0000000000f1" }, 202)
      : json(latest);
  });
  const opts = spanishCheckQuery();
  expect(await client.fetchQuery(opts)).toEqual(latest);
  expect(opts.refetchInterval({ state: { data: { ...latest, state: "running", done: 12 } } })).toBe(2000);
  for (const state of ["never", "failed", "done"] as const)
    expect(opts.refetchInterval({ state: { data: { ...latest, state } } })).toBe(false);
  expect(calls).toEqual(["GET /api/v1/web-research/eval/latest"]);
  await client.getMutationCache().build(client, startSpanishCheckMutation(client)).execute(undefined);
  expect(calls.at(-1)).toBe("POST /api/v1/web-research/eval");
  expect(client.getQueryState(webResearchKeys.latest)?.isInvalidated).toBe(true);
  client.clear();
});

describe("Internal search settings", () => {
  const settings = {
    meaning: { state: "working" as const },
    corpora: [],
    backfill: null,
    rateLimitPerMinute: 30,
  };
  it("loads R15 for provider.manage only and disables direct visits with the wrong grain", async () => {
    const client = new QueryClient();
    const fetch = vi.fn(async (_path: string, _init: RequestInit) => json(settings));
    vi.stubGlobal("fetch", fetch);
    const opts = searchSettingsQuery();
    expect(await client.fetchQuery(opts)).toEqual(settings);
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0]?.[0]).toMatch(/\/api\/v1\/search\/settings$/);
    expect(render(client, SearchSettingsContainer)).toContain("You can&#x27;t manage search");
    gate.permissions = ["provider.manage"];
    const html = render(client, SearchSettingsContainer);
    expect(html).toContain("search-meaning-status");
    expect(html).toContain("search-rate-limit");
    client.clear();
  });
  it("polls active or paused backfills every two seconds and returns to the 30-second interval after completion", () => {
    const interval = searchSettingsQuery().refetchInterval;
    expect(interval({ state: { data: settings } })).toBe(30_000);
    for (const paused of [true, false]) {
      const state = { data: { ...settings, backfill: { done: 10, total: 15, paused } } };
      expect(interval({ state })).toBe(2000);
      const off = { ...state.data, meaning: { state: "not_set_up" as const } };
      expect(interval({ state: { data: off } })).toBe(30_000);
    }
    expect(
      interval({ state: { data: { ...settings, backfill: { done: 15, total: 15, paused: false } } } }),
    ).toBe(30_000);
  });
  it("sends one confirmed reindex request, validates the acknowledgement and reloads the corpus counts", async () => {
    const client = new QueryClient();
    client.setQueryData(searchSettingsKey, settings);
    const fetch = vi.fn(async (_path: string, _init: RequestInit) => json({ started: true }, 202));
    vi.stubGlobal("fetch", fetch);
    const mutation = client.getMutationCache().build(client, reindexMutation(client));
    expect(fetch).not.toHaveBeenCalled();
    expect(await mutation.execute(undefined)).toEqual({ started: true });
    expect(fetch.mock.calls[0]?.[0]).toMatch(/\/api\/v1\/search\/reindex$/);
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(fetch).toHaveBeenCalledOnce();
    expect(client.getQueryState(searchSettingsKey)?.isInvalidated).toBe(true);
    client.clear();
  });
  it.each([
    [409, "reindex_running", "A reindex is already running."],
    [422, "not_set_up", "Set up meaning search first."],
  ] as const)(
    "uses the safe reindex reason for %i and refreshes the server state",
    async (status, code, message) => {
      const client = new QueryClient();
      client.setQueryData(searchSettingsKey, settings);
      vi.stubGlobal("fetch", async () =>
        json({ error: { code, message: "private backend detail" } }, status),
      );
      const mutation = client.getMutationCache().build(client, reindexMutation(client));
      await expect(mutation.execute(undefined)).rejects.toMatchObject({ status });
      expect(reindexError(mutation.state.error)).toBe(message);
      expect(client.getQueryState(searchSettingsKey)?.isInvalidated).toBe(true);
      client.clear();
    },
  );
});

it("marks Bing Blocked on the first blocked engine response and whenever blocks have no answers", async () => {
  const health = { calls: 1, answered: 0, empty: 0, blocked: 1, errors: 0 };
  const engines = [
    { id: "bing", label: "Bing", state: "working", health },
    { id: "mixed", label: "Mixed", state: "idle", health: { ...health, calls: 3, empty: 1, errors: 1 } },
    { id: "answered", label: "Answered", state: "working", health: { ...health, calls: 2, answered: 1 } },
    {
      id: "cooldown",
      label: "Cooldown",
      state: "resting",
      health: { ...health, calls: 1, blocked: 0, errors: 1 },
    },
  ];
  const provider = {
    id: "searxng",
    label: "SearXNG",
    layer: "engines",
    serves: ["general"],
    enabled: true,
    toggleable: true,
    state: "working",
    health,
    engines,
  };
  vi.stubGlobal("fetch", async () => json({ ...view, providers: [provider] }));
  const client = new QueryClient();
  await client.fetchQuery(webResearchSettingsQuery());
  const html = render(client);
  const state = (id: string) => html.split(`data-engine="${id}"`)[1]?.split("</li>")[0];
  expect(state("bing")).toContain(">Blocked<");
  expect(state("mixed")).toContain(">Blocked<");
  expect(state("answered")).toContain(">Answering<");
  expect(state("cooldown")).toContain(">Resting<");
  expect(html).toContain("Engines (4) · 2 blocked");
  client.clear();
});
