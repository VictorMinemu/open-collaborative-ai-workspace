import type { MeResponse } from "@ocw/contracts";
import { notifyManager, QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { ApiRequestError, bareResponseError } from "./api";
import { keepLoadedCache, refetchUnanswered, signedInMe } from "./queries";

const me = { user: { id: "u1" } } as unknown as MeResponse;

describe("signedInMe (the one rule every auth guard uses, 07.8-29)", () => {
  it("is the member while /me answers", () => {
    expect(signedInMe({ data: me, error: null })).toBe(me);
  });

  it("is null before /me answered", () => {
    expect(signedInMe({ data: undefined, error: null })).toBeNull();
  });

  it("is null when /me answered 401, even with the last /me still cached (an ended session)", () => {
    expect(
      signedInMe({ data: me, error: new ApiRequestError(401, "unauthorized", "Unauthorized") }),
    ).toBeNull();
  });

  it("keeps the member through other failures (offline, 5xx): only a 401 ends the session", () => {
    expect(signedInMe({ data: me, error: new ApiRequestError(503, "unavailable", "Down") })).toBe(me);
    expect(signedInMe({ data: me, error: new Error("network") })).toBe(me);
  });
});

describe("a refresh the server did not answer (ADR-0156)", () => {
  const refused = new ApiRequestError(403, "forbidden", "Not allowed");

  function watched(answers: Array<unknown>) {
    const qc = new QueryClient({
      queryCache: keepLoadedCache(),
      defaultOptions: { queries: { retry: false } },
    });
    const observer = new QueryObserver(qc, {
      queryKey: ["agents"],
      queryFn: async () => {
        const next = answers.shift();
        if (next instanceof Error) throw next;
        return next;
      },
    });
    const seen: string[] = [];
    // As `useQuery` does: told in a batch, and then it reads the current result.
    const stop = observer.subscribe(
      notifyManager.batchCalls(() => void seen.push(observer.getCurrentResult().status)),
    );
    return { qc, observer, seen, stop };
  }

  it("keeps what was loaded on screen and reads it again when the server is back", async () => {
    const { qc, observer, seen, stop } = watched(["one", bareResponseError(502), "two"]);
    await expect.poll(() => observer.getCurrentResult().data).toBe("one");
    await observer.refetch();
    expect(observer.getCurrentResult()).toMatchObject({ status: "success", data: "one", error: null });
    refetchUnanswered(qc);
    await expect.poll(() => observer.getCurrentResult().data).toBe("two");
    expect(seen).not.toContain("error");
    stop();
  });

  it("fails when there is nothing to show yet, or the server refused", async () => {
    const down = watched([bareResponseError(502), "one", refused]);
    await expect.poll(() => down.observer.getCurrentResult().status).toBe("error");
    refetchUnanswered(down.qc);
    await expect.poll(() => down.observer.getCurrentResult().data).toBe("one");
    await down.observer.refetch();
    expect(down.observer.getCurrentResult()).toMatchObject({ status: "error", error: refused });
    down.stop();
  });
});
