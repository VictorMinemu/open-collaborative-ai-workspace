import { QueryClient } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { ApiRequestError } from "./api";
import { backgroundKey, forgetBackground, readState } from "./background-keys";

it("never carries a title across viewer, workspace, bot, item or permission changes", () => {
  const qc = new QueryClient();
  const key = backgroundKey("one/alex", "nova", "missions", "a");
  qc.setQueryData(key, "SECRET");
  for (const other of [
    backgroundKey("one/sam", "nova", "missions", "a"),
    backgroundKey("two/alex", "nova", "missions", "a"),
    backgroundKey("one/alex", "other", "missions", "a"),
    backgroundKey("one/alex", "nova", "missions", "b"),
    backgroundKey("one/alex", "nova", "follow-ups", "a"),
  ])
    expect(qc.getQueryData(other)).toBeUndefined();
  forgetBackground(qc, "one/alex", "nova");
  expect(qc.getQueryData(key)).toBeUndefined();
  expect(readState({ isFetching: true, error: null, data: "SECRET" })).toEqual({ kind: "loading" });
  for (const status of [401, 403, 404, 410])
    expect(
      readState({
        isFetching: false,
        error: new ApiRequestError(status, "hidden", "SECRET"),
        data: "SECRET",
      }),
    ).toEqual({ kind: "unavailable" });
  expect(readState({ isFetching: false, error: new Error("SECRET"), data: "SECRET" })).toEqual({
    kind: "error",
  });
});

it("replaces stale cached data on denial and only evicts background details belonging to the revoked conversation", async () => {
  const { guardedBackgroundRead, clearConversationDetails } = await import("./background-keys");
  const qc = new QueryClient();
  const key = backgroundKey("one/alex", "nova", "missions", "a");
  const another = backgroundKey("one/alex", "nova", "tasks", "b");
  const other = backgroundKey("one/sam", "nova", "missions", "a");
  for (const next of [key, another, other])
    qc.setQueryData(next, { conversationId: "private", value: "UNREADABLE" });
  clearConversationDetails(qc, "one/alex", "private");
  expect(qc.getQueryData(key)).toBeNull();
  expect(qc.getQueryData(another)).toBeNull();
  expect(qc.getQueryData(other)).toBeTruthy();
  const blocked = await guardedBackgroundRead(async () => {
    throw new ApiRequestError(404, "hidden", "NO_TITLE");
  });
  expect(blocked).toBeNull();
  await expect(
    guardedBackgroundRead(async () => {
      throw new ApiRequestError(503, "unavailable", "offline");
    }),
  ).rejects.toBeInstanceOf(ApiRequestError);
});
