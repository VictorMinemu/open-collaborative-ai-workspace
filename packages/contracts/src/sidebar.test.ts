import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  CreateSidebarGroupRequest,
  legacySidebarSections,
  SIDEBAR_ORDER_ITEMS_MAX,
  SIDEBAR_ORDER_LISTS_MAX,
  SidebarOrderKey,
  SidebarOrders,
  SidebarSectionKey,
  SidebarState,
  sidebarOpenByDefault,
  UpdateSidebarGroupRequest,
  UpdateSidebarOrdersRequest,
  UpdateSidebarSectionsRequest,
} from "./sidebar";

const id = randomUUID();
const ok = (schema: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  schema.safeParse(v).success;

describe("sidebar section keys", () => {
  it("accepts fixed names and ids, never a free text (a name can't be stored as a key)", () => {
    for (const key of [
      "wz:needs",
      "wz:personal",
      "wz:settled",
      `wz:unit:${id}`,
      `wz:project:${id}`,
      `wz:repo:${id}`,
      "chat:org",
      "chat:ai",
      "chat:dms",
      "chat:more",
      `chat:unit:${id}`,
      "agent:pinned",
      "agent:older",
      `group:${id}`,
    ])
      expect(ok(SidebarSectionKey, key), key).toBe(true);
    for (const key of ["", "needs", "wz:Marketing", "wz:unit:marketing", `wz:unit:${id}x`, `other:${id}`, id])
      expect(ok(SidebarSectionKey, key), key).toBe(false);
  });

  it("starts Work Zone closed except Needs you, and leaves Chats and Agents open", () => {
    for (const key of [
      "wz:personal",
      "wz:settled",
      `wz:unit:${id}`,
      `wz:project:${id}`,
      `wz:repo:${id}`,
      "chat:more",
    ])
      expect(sidebarOpenByDefault(key), key).toBe(false);
    for (const key of ["wz:needs", "chat:org", `chat:unit:${id}`, "chat:ai", "agent:older", `group:${id}`])
      expect(sidebarOpenByDefault(key), key).toBe(true);
  });
});

describe("sidebar requests", () => {
  it("bounds a sections change and refuses an empty or unknown one", () => {
    expect(ok(UpdateSidebarSectionsRequest, { open: { "wz:personal": true } })).toBe(true);
    expect(ok(UpdateSidebarSectionsRequest, { open: { "wz:personal": true }, onlyMissing: true })).toBe(true);
    expect(ok(UpdateSidebarSectionsRequest, { open: {} })).toBe(false);
    expect(ok(UpdateSidebarSectionsRequest, { open: { Marketing: true } })).toBe(false);
    expect(ok(UpdateSidebarSectionsRequest, { open: { "wz:personal": "yes" } })).toBe(false);
    expect(ok(UpdateSidebarSectionsRequest, { open: { "wz:personal": true }, userId: id })).toBe(false);
    const many = Object.fromEntries(Array.from({ length: 501 }, () => [`wz:project:${randomUUID()}`, true]));
    expect(ok(UpdateSidebarSectionsRequest, { open: many })).toBe(false);
  });

  it("names a group with 1 to 60 visible characters", () => {
    expect(CreateSidebarGroupRequest.parse({ area: "chats", name: "  Client   A " }).name).toBe("Client A");
    for (const name of ["", "   ", "x".repeat(61), "\u200b"])
      expect(ok(CreateSidebarGroupRequest, { area: "chats", name }), JSON.stringify(name)).toBe(false);
  });

  it("asks for the agent exactly in the agent area", () => {
    expect(ok(CreateSidebarGroupRequest, { area: "agent", agentId: id, name: "A" })).toBe(true);
    expect(ok(CreateSidebarGroupRequest, { area: "agent", name: "A" })).toBe(false);
    expect(ok(CreateSidebarGroupRequest, { area: "chats", agentId: id, name: "A" })).toBe(false);
  });

  it("changes a name, a place or both, never nothing", () => {
    expect(ok(UpdateSidebarGroupRequest, { name: "B" })).toBe(true);
    expect(ok(UpdateSidebarGroupRequest, { beforeId: null })).toBe(true);
    expect(ok(UpdateSidebarGroupRequest, {})).toBe(false);
  });
});

describe("legacySidebarSections (the state older versions kept in the browser)", () => {
  it("turns both old shapes into open or closed keys and drops anything it can't name", () => {
    expect(
      legacySidebarSections({
        workZone: JSON.stringify({
          settled: false,
          personal: true,
          needs: true,
          [id]: false,
          "Bad key": true,
          x: 1,
        }),
        chat: JSON.stringify(["org", id, "nope", 3]),
      }),
    ).toEqual({
      "wz:settled": true,
      "wz:personal": false,
      "wz:needs": false,
      [`wz:unit:${id}`]: true,
      "chat:org": false,
      [`chat:unit:${id}`]: false,
    });
  });

  it("reads corrupt or absent values as nothing", () => {
    expect(legacySidebarSections({ workZone: "{", chat: null })).toEqual({});
    expect(legacySidebarSections({ workZone: "[]", chat: "{}" })).toEqual({});
  });
});

describe("the person's own order of the Work Zone (ADR-0170)", () => {
  const ids = (n: number) => Array.from({ length: n }, () => randomUUID());

  it("names a list by a fixed word or a stable id", () => {
    for (const key of [
      "wz:sections",
      "wz:personal",
      `wz:unit:${id}`,
      `wz:project:${id}`,
      `wz:repo:${id}`,
      `wz:session:${id}`,
    ])
      expect(ok(SidebarOrderKey, key), key).toBe(true);
    for (const key of ["", "wz:needs", "wz:settled", "wz:unit:Finance", "chat:org", `group:${id}`, id])
      expect(ok(SidebarOrderKey, key), key).toBe(false);
  });

  it("holds ids only, each once, and Personal only among the sections", () => {
    expect(ok(SidebarOrders, { "wz:sections": [id, "personal"], [`wz:unit:${id}`]: ids(3) })).toBe(true);
    expect(ok(SidebarOrders, { "wz:sections": ["Finance"] })).toBe(false);
    expect(ok(SidebarOrders, { "wz:sections": ["needs"] })).toBe(false);
    expect(ok(SidebarOrders, { "wz:personal": ["personal"] })).toBe(false);
    expect(ok(SidebarOrders, { "wz:personal": [id, id] })).toBe(false);
    // The database's check takes the lower-case form only.
    expect(ok(SidebarOrders, { "wz:personal": ["ABCDEF01-0000-4000-8000-000000000000"] })).toBe(false);
  });

  it("bounds a change; an empty list asks for the automatic order", () => {
    expect(ok(UpdateSidebarOrdersRequest, { orders: { "wz:personal": [] } })).toBe(true);
    expect(ok(UpdateSidebarOrdersRequest, { orders: { "wz:personal": ids(SIDEBAR_ORDER_ITEMS_MAX) } })).toBe(
      true,
    );
    expect(
      ok(UpdateSidebarOrdersRequest, { orders: { "wz:personal": ids(SIDEBAR_ORDER_ITEMS_MAX + 1) } }),
    ).toBe(false);
    expect(ok(UpdateSidebarOrdersRequest, { orders: {} })).toBe(false);
    expect(ok(UpdateSidebarOrdersRequest, { orders: { "wz:personal": [id] }, userId: id })).toBe(false);
    const many = Object.fromEntries(ids(SIDEBAR_ORDER_LISTS_MAX + 1).map((x) => [`wz:repo:${x}`, [id]]));
    expect(ok(UpdateSidebarOrdersRequest, { orders: many })).toBe(false);
  });

  it("reads the answer of an API without orders", () => {
    expect(SidebarState.parse({ sections: {}, groups: [] }).orders).toBeUndefined();
  });
});
