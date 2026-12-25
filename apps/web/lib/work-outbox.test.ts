import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "./api";
import {
  clearHeldPrompts,
  deliverHeldPrompts,
  dropHeldPrompt,
  holdPrompt,
  keepHeldPromptsOf,
  readHeldPrompts,
  retryHeldPrompt,
  saveHeldPrompts,
  useWorkOutbox,
} from "./work-outbox";

const A = "session-a";
const B = "session-b";
const intent = (operationId: string, body = operationId) => ({
  operationId,
  body,
  learningInput: { kind: "excluded" as const },
});
const held = () =>
  useWorkOutbox.getState().held.map((i) => [i.intent.operationId, i.state, ...(i.reason ? [i.reason] : [])]);
const always = () => true;
const asMe = async () => "me";

describe("messages held during an interruption", () => {
  beforeEach(() => clearHeldPrompts());

  it("go out once each, in order, and only for the person who wrote them", async () => {
    holdPrompt("me", A, intent("1"));
    holdPrompt("other", A, intent("2"));
    holdPrompt("me", B, intent("3"));
    holdPrompt("me", A, intent("1"));
    const send = vi.fn(async (_item: unknown) => {
      // A message written during the delivery joins it.
      if (send.mock.calls.length === 1) holdPrompt("me", A, intent("4"));
    });
    const [done, busy] = await Promise.all([
      deliverHeldPrompts("me", always, asMe, send),
      deliverHeldPrompts("me", always, asMe, send),
    ]);
    expect([done, busy]).toEqual([true, false]);
    expect(
      send.mock.calls.map(([item]) => (item as { intent: { operationId: string } }).intent.operationId),
    ).toEqual(["1", "3", "4"]);
    expect(held()).toEqual([["2", "waiting"]]);
  });

  it("are dropped, never sent, when another account signed in during the interruption", async () => {
    holdPrompt("me", A, intent("1"));
    holdPrompt("me", B, intent("2"));
    const send = vi.fn();
    expect(await deliverHeldPrompts("me", always, async () => "someone else", send)).toBe(true);
    expect(send).not.toHaveBeenCalled();
    expect(held()).toEqual([]);
  });

  it("of another account leave the tab once the signed-in one is known", () => {
    holdPrompt("other", A, intent("1"));
    holdPrompt("me", A, intent("2"));
    keepHeldPromptsOf("me");
    expect(held()).toEqual([["2", "waiting"]]);
  });

  it.each([0, 429, 503])(
    "wait again with the same operation when the API gave no answer (%s)",
    async (status) => {
      holdPrompt("me", A, intent("1"));
      holdPrompt("me", A, intent("2"));
      const send = vi.fn().mockRejectedValueOnce(new ApiRequestError(status, "failed", "Failed"));
      expect(await deliverHeldPrompts("me", always, asMe, send)).toBe(false);
      expect(send).toHaveBeenCalledOnce();
      expect(held()).toEqual([
        ["1", "waiting"],
        ["2", "waiting"],
      ]);
      expect(await deliverHeldPrompts("me", always, asMe, send)).toBe(true);
      expect(send.mock.calls[1]![0].intent).toEqual(send.mock.calls[0]![0].intent);
      expect(held()).toEqual([]);
    },
  );

  it("a refusal stays on screen with its reason and is never sent again by itself", async () => {
    holdPrompt("me", A, intent("1"));
    holdPrompt("me", A, intent("2"));
    const send = vi.fn().mockRejectedValueOnce(new ApiRequestError(403, "forbidden", "No access"));
    expect(await deliverHeldPrompts("me", always, asMe, send)).toBe(true);
    expect(held()).toEqual([["1", "failed", "No access"]]);
    await deliverHeldPrompts("me", always, asMe, send);
    expect(send).toHaveBeenCalledTimes(2);
    retryHeldPrompt("1");
    expect(held()).toEqual([["1", "waiting"]]);
    dropHeldPrompt("1");
    expect(held()).toEqual([]);
  });

  it("stop when the person leaves", async () => {
    holdPrompt("me", A, intent("1"));
    const send = vi.fn();
    await deliverHeldPrompts("me", () => false, asMe, send);
    expect(send).not.toHaveBeenCalled();
    expect(held()).toEqual([["1", "waiting"]]);
  });

  it("survive a reload unsent, and a secret never reaches browser storage", () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
      removeItem: (key: string) => void values.delete(key),
    };
    holdPrompt("me", A, intent("1", "Fix the login"));
    holdPrompt(
      "me",
      A,
      intent("2", `-----BEGIN PRIVATE KEY-----\n${"a".repeat(64)}\n-----END PRIVATE KEY-----`),
    );
    saveHeldPrompts(storage, useWorkOutbox.getState().held);
    expect([...values.values()].join()).not.toContain("PRIVATE KEY");
    expect(readHeldPrompts(storage)).toMatchObject([
      { sessionId: A, state: "failed", intent: { operationId: "1", body: "Fix the login" } },
    ]);
    saveHeldPrompts(storage, []);
    expect(values.size).toBe(0);
    values.set("ocw.workzone.outbox.v1", "{");
    expect(readHeldPrompts(storage)).toEqual([]);
  });
});
