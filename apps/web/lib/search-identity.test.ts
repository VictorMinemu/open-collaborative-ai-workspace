import { QueryClient, skipToken } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { SEARCH_KIND_ORDER } from "./search-model";
import {
  forgetRecentSearches,
  readRecentSearches,
  rememberSearch,
  searchKindOptions,
} from "./search-queries";
import { shareScopeKey } from "./shared-visibility";

afterEach(() => vi.unstubAllGlobals());

it.each(SEARCH_KIND_ORDER)("only reuses %s results for the same signed-in member session", (kind) => {
  const client = new QueryClient();
  const options = (scope: string | null) => searchKindOptions(kind, { q: "inspection" }, scope);
  const key = (org: string, user: string, session: string) =>
    options(shareScopeKey(org, user, session, 0)).queryKey;
  const original = key("company", "reader", "first");
  client.setQueryData(original, { pages: [], pageParams: [] });
  expect(client.getQueryData(key("company", "reader", "first"))).toBeDefined();
  expect(client.getQueryData(key("other", "reader", "first"))).toBeUndefined();
  expect(client.getQueryData(key("company", "peer", "first"))).toBeUndefined();
  expect(client.getQueryData(key("company", "reader", "second"))).toBeUndefined();
  expect(client.getQueryData(options(null).queryKey)).toBeUndefined();
  expect(options(null).enabled).toBe(false);
  expect(options(null).queryFn).toBe(skipToken);
  client.clear();
});

function browser() {
  const entries = new Map([["ocw.search.recent", JSON.stringify(["legacy phrase"])]]);
  const localStorage = {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
    removeItem: (key: string) => entries.delete(key),
  };
  vi.stubGlobal("window", { localStorage });
  return entries;
}

it("keeps browser history private to one workspace member and ignores records without an owner", () => {
  const entries = browser();
  const owner = JSON.stringify(["company", "reader"]);
  const peer = JSON.stringify(["company", "peer"]);
  const other = JSON.stringify(["elsewhere", "reader"]);
  expect(readRecentSearches(owner)).toEqual([]);
  for (const text of ["oldest", "second", "third", "fourth", "fifth", " Six ", "SIX"])
    rememberSearch(text, owner);
  expect(readRecentSearches(owner)).toEqual(["SIX", "fifth", "fourth", "third", "second"]);
  expect(readRecentSearches(peer)).toEqual([]);
  expect(readRecentSearches(other)).toEqual([]);
  expect(readRecentSearches(null)).toEqual([]);
  rememberSearch("unsigned", null);
  expect([...entries.values()].join()).not.toContain("unsigned");
  rememberSearch("invoice", peer);
  forgetRecentSearches(owner);
  expect(readRecentSearches(owner)).toEqual([]);
  expect(readRecentSearches(peer)).toEqual(["invoice"]);
});

it("keeps search usable without storage", () => {
  vi.stubGlobal("window", {
    get localStorage() {
      throw new Error("disabled");
    },
  });
  expect(readRecentSearches("owner")).toEqual([]);
  expect(rememberSearch(" meeting ", "owner")).toEqual(["meeting"]);
  expect(() => forgetRecentSearches("owner")).not.toThrow();
});
