import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { ApiRequestError } from "./api";
import { type Kept, keptQuery, keptStatus } from "./kept-query";

/** Reads a query three times through a real QueryClient and records what the list showed at every change. */
async function shown(answers: (string | Error)[]) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let n = 0;
  const observer = new QueryObserver<string>(qc, {
    queryKey: ["list"],
    queryFn: async () => {
      const a = answers[n++] ?? new Error("no more answers");
      if (a instanceof Error) throw a;
      return a;
    },
  });
  const seen: Kept<string>[] = [];
  const stop = observer.subscribe((r) => seen.push(keptQuery(r)));
  await observer.refetch({ cancelRefetch: false });
  for (let i = 1; i < answers.length; i++) await observer.refetch();
  await new Promise((r) => setTimeout(r, 0));
  stop();
  qc.clear();
  return { seen, last: seen.at(-1) as Kept<string> };
}

describe("keptQuery over a real query", () => {
  it("keeps the last answer through a failed refresh and says it is stale", async () => {
    const { seen, last } = await shown(["files", new Error("down"), new Error("down")]);
    const since = seen.slice(seen.findIndex((k) => k.data !== undefined));
    expect(since.every((k) => k.data === "files" && !k.failed)).toBe(true);
    expect(last).toEqual({ data: "files", failed: false, stale: true });
  });

  it("a list that never arrived stays failed while it is read again: no flicker back to loading", async () => {
    const { seen } = await shown([new Error("down"), new Error("down"), new Error("down")]);
    const since = seen.slice(seen.findIndex((k) => k.failed));
    expect(since.length).toBeGreaterThan(2);
    expect(since.every((k) => k.failed)).toBe(true);
  });

  it("recovers with the first answer", async () => {
    const { last } = await shown([new Error("down"), "files"]);
    expect(last).toEqual({ data: "files", failed: false, stale: false });
  });

  it("drops what the viewer may no longer read", async () => {
    const { last } = await shown(["files", new ApiRequestError(404, "not_found", "gone")]);
    expect(last).toEqual({ data: undefined, failed: true, stale: false });
  });

  it("names the three states a root shows", () => {
    const base = { data: undefined, isError: false, error: null, errorUpdateCount: 0 };
    expect(keptStatus(base)).toBe("loading");
    expect(keptStatus({ ...base, errorUpdateCount: 1 })).toBe("error");
    expect(keptStatus({ ...base, data: [], isError: true, error: new Error("down") })).toBe("ready");
  });
});
