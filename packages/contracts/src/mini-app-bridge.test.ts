import { expect, it } from "vitest";
import { MiniAppHello, MiniAppReply, MiniAppRequest } from "./mini-app-bridge";

const id = "0190d5e2-7c3a-7cc2-9d2e-6a1b2c3d4e5f";
const hello = { abi: 1, correlation: id, kind: "hello" };
const header = {
  abi: 1,
  correlation: id,
  scope: { appId: id, releaseId: id, digest: "d".repeat(64), generation: 2 },
  seq: 1,
};

it("refuses extra authority, unexpected operations, prototypes and stale protocol cells", () => {
  expect(MiniAppHello.safeParse(hello).success).toBe(true);
  expect(MiniAppHello.safeParse({ ...hello, port: 2 }).success).toBe(false);
  const message = { ...header, kind: "request", call: { op: "ocw.db.query", alias: "visits", query: {} } };
  expect(MiniAppRequest.safeParse(message).success).toBe(true);
  for (const patch of [
    { abi: 2 },
    { seq: 0 },
    { correlation: "secret" },
    { handle: "h".repeat(43) },
    { userId: id },
    { authorization: "token" },
    { call: { op: "fetch", alias: "visits" } },
    { call: { ...message.call, query: { url: "/other" } } },
    { scope: { ...header.scope, digest: "wrong" } },
  ])
    expect(MiniAppRequest.safeParse({ ...message, ...patch }).success).toBe(false);
  for (const data of [
    { op: "get", id },
    { op: "query", query: {} },
    { op: "create", values: { a: true } },
    { op: "update", id, version: 1, values: { a: false }, unset: [] },
    { op: "delete", id, version: 1 },
    { op: "subscribe" },
    { op: "unsubscribe" },
  ]) {
    const call = { ...data, op: "ocw.db." + data.op, alias: "visits" };
    expect(MiniAppRequest.safeParse({ ...message, call }).success, call.op).toBe(true);
  }
  const error = { ...header, kind: "reply", result: { kind: "error", code: "conflict" } };
  expect(MiniAppReply.parse(error)).toEqual(error);
  expect(MiniAppReply.safeParse({ ...error, result: { ...error.result, details: {} } }).success).toBe(false);
});
