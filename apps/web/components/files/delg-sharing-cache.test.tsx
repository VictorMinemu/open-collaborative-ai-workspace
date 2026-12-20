import { randomUUID } from "node:crypto";
import { EventTypes, SearchOverview } from "@ocw/contracts";
import { QueryClient, QueryClientProvider, QueryObserver, skipToken } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { fileKeys } from "@/lib/file-query-keys";
import { queryKeys } from "@/lib/queries";
import { onBootstrapFrame } from "@/lib/realtime";
import { searchKeys, searchKindOptions, searchOverviewOptions } from "@/lib/search-queries";
import { purgeSharedViews, readLease, shareEpoch, useShareScope } from "@/lib/shared-visibility";

it("aborts old viewer responses across revision changes, independent sessions, replay and logout", async () => {
  const qc = new QueryClient(),
    second = new QueryClient();
  const before = shareEpoch(qc),
    other = shareEpoch(second);
  const lease = readLease(qc),
    unrelated = readLease(second);
  const itemId = randomUUID();
  const keys = [
    ["files", "shared", "session", before, itemId, 2, 1],
    ["search", "kind", "files", { q: "notes" }, "session", before],
    ["search", "overview", "notes", "session", before],
  ];
  for (const key of keys) qc.setQueryData(key, { name: "Expired copy" });
  qc.setQueryData(fileKeys.saved, ["Still mine"]);
  qc.setQueryData(["search", "messages", {}], ["Another result"]);
  const frame = {
    op: "ev",
    type: EventTypes.fileShareChanged,
    data: { revision: randomUUID() },
  } as Parameters<typeof onBootstrapFrame>[1];
  onBootstrapFrame(qc, frame);
  expect(lease.signal.aborted).toBe(true);
  expect(unrelated.signal.aborted).toBe(false);
  expect(shareEpoch(qc)).not.toBe(before);
  expect(shareEpoch(second)).toBe(other);
  for (const key of keys) expect(qc.getQueryData(key)).toBeUndefined();
  expect(qc.getQueryData(fileKeys.saved)).toEqual(["Still mine"]);
  expect(qc.getQueryData(["search", "messages", {}])).toEqual(["Another result"]);
  const after = readLease(qc);
  onBootstrapFrame(qc, frame);
  expect(after.signal.aborted).toBe(true);
  const current = readLease(qc);
  purgeSharedViews(qc);
  expect(current.signal.aborted).toBe(true);
  lease.release();
  current.release();
  after.release();
  unrelated.release();
  qc.clear();
  second.clear();
});

it("uses a disabled scope until every current reader identifier is present", () => {
  const client = new QueryClient();
  function Scope() {
    const scope = useShareScope();
    return <span>{scope ? "ready" : "unavailable"}</span>;
  }
  const render = () =>
    renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <Scope />
      </QueryClientProvider>,
    );
  const user = { id: randomUUID() },
    organization = { id: randomUUID() },
    sessionId = randomUUID();
  for (const partial of [
    { user },
    { organization, sessionId },
    { user, organization },
    { user, sessionId },
  ]) {
    client.setQueryData(queryKeys.me, partial);
    expect(render()).toContain("unavailable");
  }
  client.setQueryData(queryKeys.me, { user, organization, sessionId });
  expect(render()).toContain("ready");
  client.clear();
});

it("never resolves a file hit or overview from a pre-identity key when the current session is lost", () => {
  const client = new QueryClient();
  const filters = { q: "budget" };
  const dormant = [
    [searchKeys.overview(filters.q), searchOverviewOptions(filters.q, null)],
    [searchKeys.kind("files", filters), searchKindOptions("files", filters, null)],
  ] as const;
  for (const [key, options] of dormant) {
    client.setQueryData(key, { name: "Prior document" });
    expect(options.enabled).toBe(false);
    expect(options.queryFn).toBe(skipToken);
    expect(client.getQueryData(options.queryKey)).toBeUndefined();
  }
  client.clear();
});

it("drops an ongoing palette transition as soon as the session, member or share generation changes", () => {
  const client = new QueryClient();
  const scope = JSON.stringify(["org", "member", "session", 0]);
  const entered = searchOverviewOptions("invoice", scope);
  const prior = SearchOverview.parse({
    messages: [],
    people: [],
    channels: [],
    sharedFiles: [
      {
        ref: { root: "shared", itemId: randomUUID(), generation: 1, version: 3 },
        name: "Prior document",
        type: "text/plain",
        updatedAt: new Date().toISOString(),
      },
    ],
  });
  client.setQueryData(entered.queryKey, prior);
  const observer = new QueryObserver(client, entered);
  expect(observer.getCurrentResult().data).toBe(prior);
  observer.setOptions(searchOverviewOptions("invoices", scope));
  expect(observer.getCurrentResult().data).toBe(prior);
  expect(observer.getCurrentResult().isPlaceholderData).toBe(true);
  for (const changed of [
    null,
    JSON.stringify(["org", "member", "session", 1]),
    JSON.stringify(["org", "member", "new", 0]),
    JSON.stringify(["org", "other", "session", 0]),
    JSON.stringify(["other", "member", "session", 0]),
  ]) {
    observer.setOptions(searchOverviewOptions("invoices", changed));
    expect(observer.getCurrentResult().data).toBeUndefined();
    expect(observer.getCurrentResult().isPlaceholderData).toBe(false);
  }
  observer.destroy();
  client.clear();
});
