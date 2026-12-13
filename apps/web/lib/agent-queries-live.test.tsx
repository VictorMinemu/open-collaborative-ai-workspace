import { EventTypes } from "@ocw/contracts";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { agentKeys, onAgentChatFrame } from "./agent-queries";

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
