import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  ClientFrame,
  EventTypes,
  isPresenceTopic,
  MiniAppChanged,
  parseTopic,
  Topic,
  topic,
} from "./realtime";

it("separates mount streams from presence, account and board topics", () => {
  const id = randomUUID(),
    address = topic("map", id);
  expect(Topic.parse(address)).toBe("map:" + id);
  expect(parseTopic(address)).toEqual({ prefix: "map", id });
  expect(isPresenceTopic(address)).toBe(false);
  expect(Topic.safeParse(address + ":other").success).toBe(false);
  expect(ClientFrame.safeParse({ op: "sub", topic: address, presence: true }).success).toBe(false);
  expect(ClientFrame.safeParse({ op: "eph", topic: address, type: "typing", data: {} }).success).toBe(false);
  expect(ClientFrame.safeParse({ op: "sub", topic: topic("conv", id), presence: true }).success).toBe(true);
});
it("allows a content-free refresh or retirement signal only", () => {
  expect(EventTypes.miniAppChanged).toBe("mini_app.changed");
  for (const kind of ["refresh", "closed"]) expect(MiniAppChanged.parse({ kind })).toEqual({ kind });
  for (const key of ["appId", "id", "version", "title", "row", "handle", "revision", "alias"])
    expect(MiniAppChanged.safeParse({ kind: "refresh", [key]: "hidden" }).success).toBe(false);
});
