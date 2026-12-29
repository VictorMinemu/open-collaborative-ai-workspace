import { EventTypes } from "@ocw/contracts";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { agentKeys, onAgentChatFrame } from "./agent-queries";
import { inboxKeys } from "./approval-cache";

/** A fetch that resolves only when the test says so. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("agent_chat.updated while the chat is already being fetched", () => {
  it("refetches after the in-flight read, so a title stored meanwhile is shown (CI 468, 470)", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const key = agentKeys.chat("c1");
    const answers = [
      deferred<{ title: string }>(),
      deferred<{ title: string }>(),
      deferred<{ title: string }>(),
    ];
    let calls = 0;
    // The open chat's header watches the query (an active observer), like `useAgentChat`.
    const observer = new QueryObserver(qc, {
      queryKey: key,
      // Like `useAgentChat`'s read, it takes the abort signal (so a restart can cancel it).
      queryFn: ({ signal }) => {
        const answer = answers[calls] ?? answers[answers.length - 1];
        calls += 1;
        return new Promise<{ title: string }>((resolve, reject) => {
          signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
          void answer?.promise.then(resolve);
        });
      },
    });
    const unsubscribe = observer.subscribe(() => undefined);
    const event = () =>
      onAgentChatFrame(qc, {
        op: "ev",
        type: EventTypes.agentChatUpdated,
        data: { conversationId: "c1", agentId: "a1" },
      });
    // The new chat is open (its first read answered)…
    await flush();
    answers[0]?.resolve({ title: "New chat" });
    await flush();
    // …the reply's event starts a read before the titler stored the title…
    event();
    await flush();
    expect(calls).toBe(2);
    // …and the title's event arrives while that read is still in flight.
    event();
    answers[1]?.resolve({ title: "pending" });
    await flush();
    answers[2]?.resolve({ title: "Plan the Q1" });
    await flush();
    await flush();
    expect(calls).toBe(3);
    expect(qc.getQueryData<{ title: string }>(key)?.title).toBe("Plan the Q1");
    unsubscribe();
  });
});

describe("a chat archived or brought back somewhere else", () => {
  it("what waits for the person is read again: the ids do not say which chats left or returned", () => {
    const qc = new QueryClient();
    qc.setQueryData(inboxKeys.all, { items: [] });
    onAgentChatFrame(qc, {
      op: "ev",
      type: EventTypes.agentChatUpdated,
      data: { conversationId: "c1", agentId: "a1" },
    });
    expect(qc.getQueryState(inboxKeys.all)?.isInvalidated).toBe(true);
  });
});

describe("personal agents created in another window", () => {
  it.each([true, false])(
    "refreshes one roster after creation, even during an older read (cached %s)",
    async (cached) => {
      vi.useFakeTimers();
      const qc = new QueryClient();
      const key = agentKeys.personal;
      const previous = deferred<string[]>();
      const fresh = deferred<string[]>();
      const frame = { op: "ev", type: EventTypes.agentCreated, data: { scope: "personal", id: "new" } };
      let calls = 0;
      if (cached) qc.setQueryData(key, ["before"]);
      const observer = new QueryObserver(qc, {
        queryKey: key,
        staleTime: 30_000,
        queryFn: () => (++calls === 1 && !cached ? previous : fresh).promise,
      });
      const stop = observer.subscribe(() => {});
      try {
        const before = cached ? 0 : 1;
        expect(calls).toBe(before);
        onAgentChatFrame(qc, frame);
        onAgentChatFrame(qc, frame);
        await vi.advanceTimersByTimeAsync(100);
        expect(calls).toBe(before + 1);
        // Only the authorized roster response can add a row, never the event.
        expect(qc.getQueryData(key)).toEqual(cached ? ["before"] : undefined);
        fresh.resolve(["new"]);
        await vi.advanceTimersByTimeAsync(0);
        previous.resolve(["before"]);
        await vi.advanceTimersByTimeAsync(200);
        expect(observer.getCurrentResult().data).toEqual(["new"]);
        expect(calls).toBe(before + 1);
      } finally {
        stop();
        qc.clear();
        vi.useRealTimers();
      }
    },
  );

  it("expires the inactive personal list only for a personal creation", () => {
    const qc = new QueryClient();
    try {
      qc.setQueryData(agentKeys.personal, []);
      for (const data of [null, {}, { scope: "team" }]) {
        onAgentChatFrame(qc, { op: "ev", type: EventTypes.agentCreated, data });
      }
      expect(qc.getQueryState(agentKeys.personal)?.isInvalidated).toBe(false);
      onAgentChatFrame(qc, { op: "ev", type: EventTypes.agentCreated, data: { scope: "personal" } });
      expect(qc.getQueryState(agentKeys.personal)?.isInvalidated).toBe(true);
      expect(qc.getQueryData(agentKeys.personal)).toEqual([]);
    } finally {
      qc.clear();
    }
  });
});
