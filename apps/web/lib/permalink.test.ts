import { describe, expect, it } from "vitest";
import { isPermalinkId, legacyDmRedirect, parsePermalink, permalinkPath } from "./permalink";

const conv = "6f1c1a52-2b8e-4a36-9a43-0d2d4f1b7e01";
const msg = "0b7f2f5e-8f3e-4f0a-b0a5-5b8d1d0c9a11";
const root = "c5d0e3a4-1f2b-4c3d-8e9f-0a1b2c3d4e5f";

describe("permalinkPath (P-06: ids only)", () => {
  it("channel message", () => {
    expect(permalinkPath({ id: conv, kind: "channel" }, msg)).toBe(`/chat/${conv}?m=${msg}`);
  });
  it("thread reply keeps the root as thread=", () => {
    expect(permalinkPath({ id: conv, kind: "channel" }, msg, root)).toBe(
      `/chat/${conv}?thread=${root}&m=${msg}`,
    );
  });
  it("DMs and group DMs live under /chat/dm and are flat", () => {
    expect(permalinkPath({ id: conv, kind: "dm" }, msg)).toBe(`/chat/dm/${conv}?m=${msg}`);
    expect(permalinkPath({ id: conv, kind: "group" }, msg, root)).toBe(`/chat/dm/${conv}?m=${msg}`);
  });
  it("agent chats live in the Agent section and are flat (07.23, D-01)", () => {
    expect(permalinkPath({ id: conv, kind: "agent_chat" }, msg)).toBe(`/agent/c/${conv}?m=${msg}`);
    expect(permalinkPath({ id: conv, kind: "agent_chat" }, msg, root)).toBe(`/agent/c/${conv}?m=${msg}`);
    expect(permalinkPath({ id: "a/b", kind: "agent_chat" }, "x&y")).toBe("/agent/c/a%2Fb?m=x%26y");
  });
  it("never lets a value break out of its parameter", () => {
    expect(permalinkPath({ id: "a/b", kind: "channel" }, "x&thread=y")).toBe("/chat/a%2Fb?m=x%26thread%3Dy");
  });
});

describe("parsePermalink", () => {
  it("round-trips permalinkPath", () => {
    const path = permalinkPath({ id: conv, kind: "channel" }, msg, root);
    expect(parsePermalink(new URL(path, "http://x").searchParams)).toEqual({
      messageId: msg,
      threadRootId: root,
    });
  });
  it("absent or empty values are null", () => {
    expect(parsePermalink(new URLSearchParams(""))).toEqual({ messageId: null, threadRootId: null });
    expect(parsePermalink(new URLSearchParams("m=&thread=%20"))).toEqual({
      messageId: null,
      threadRootId: null,
    });
  });
  it("keeps a malformed id as given (the view reports it unavailable)", () => {
    expect(parsePermalink(new URLSearchParams("m=nope")).messageId).toBe("nope");
    expect(isPermalinkId("nope")).toBe(false);
    expect(isPermalinkId(msg)).toBe(true);
  });
});

describe("legacyDmRedirect (07.23, D-01, UI-SPEC § 9.2: old /chat/dm/<id> links)", () => {
  const bot = "8a1d0c3e-1b2c-4d5e-9f00-112233445566";
  const personalDm = {
    id: conv,
    counterpart: { kind: "agent", id: bot, scope: "personal" },
  } as const;

  it("a personal agent's DM opens in the Agent section, keeping ?m= and every other parameter", () => {
    expect(legacyDmRedirect({ dm: personalDm, agentChat: undefined, search: "" })).toBe(
      `/agent/${bot}/c/${conv}`,
    );
    expect(legacyDmRedirect({ dm: personalDm, agentChat: undefined, search: `m=${msg}` })).toBe(
      `/agent/${bot}/c/${conv}?m=${msg}`,
    );
    expect(legacyDmRedirect({ dm: personalDm, agentChat: undefined, search: `m=${msg}&from=digest` })).toBe(
      `/agent/${bot}/c/${conv}?m=${msg}&from=digest`,
    );
  });

  it("team bots, people and groups stay on the DM route", () => {
    for (const counterpart of [
      { kind: "agent", id: bot, scope: "team" },
      { kind: "user", id: bot },
      { kind: "group" },
    ]) {
      expect(
        legacyDmRedirect({ dm: { id: conv, counterpart }, agentChat: undefined, search: `m=${msg}` }),
      ).toBeNull();
    }
  });

  it("an agent chat id (not a DM) opens /agent/c/<id> from the id the API answered, keeping ?m=", () => {
    const agentChat = { id: conv, agentId: bot };
    expect(legacyDmRedirect({ dm: undefined, agentChat, search: `m=${msg}` })).toBe(
      `/agent/c/${conv}?m=${msg}`,
    );
    expect(legacyDmRedirect({ dm: undefined, agentChat, search: "" })).toBe(`/agent/c/${conv}`);
  });

  it("stays put while nothing is known (the DM view decides: skeleton, missing or unavailable)", () => {
    expect(legacyDmRedirect({ dm: undefined, agentChat: undefined, search: `m=${msg}` })).toBeNull();
  });

  it("only ever builds a same-origin path from API ids (T-07.23-25-01)", () => {
    const odd = { id: "a/../b", counterpart: { kind: "agent", id: "//evil.example", scope: "personal" } };
    const to = legacyDmRedirect({ dm: odd, agentChat: undefined, search: "next=https://evil.example" });
    expect(to).toBe("/agent/%2F%2Fevil.example/c/a%2F..%2Fb?next=https%3A%2F%2Fevil.example");
    expect(to?.startsWith("/agent/")).toBe(true);
  });
});
