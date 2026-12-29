import type { Permission } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { ACCOUNT_SECTIONS, accountSections } from "./account-nav";
import { SETTINGS_SECTIONS } from "./settings-nav";

const ids = (grainsOff: readonly Permission[], keep: { connections: boolean; keychain: boolean }) =>
  accountSections((p) => grainsOff.includes(p), keep).map((s) => s.id);

const nothingToKeep = { connections: false, keychain: false };

describe("Settings › Account entries (07.3 module gating, 07.4 withdrawal: #196 and the 07.4 verification warning)", () => {
  it("everything is listed while every grain is on", () => {
    expect(ids([], nothingToKeep)).toEqual([
      "profile",
      "appearance",
      "security",
      "notifications",
      "people",
      "digest",
      "ai-chat",
      "work-zone",
      "dictation-language",
      "connections",
      "keychain",
    ]);
  });

  it("Bots off with nothing of the member's own: Connections and Keychain leave", () => {
    expect(ids(["connector.connect", "vault.use", "automation.create"], nothingToKeep)).toEqual([
      "profile",
      "appearance",
      "security",
      "notifications",
      "people",
      "ai-chat",
      "work-zone",
      "dictation-language",
    ]);
  });

  it("Bots off: Keychain stays while the member has keys to manage, so they can find and delete them", () => {
    expect(
      ids(["connector.connect", "vault.use", "automation.create"], { connections: false, keychain: true }),
    ).toEqual([
      "profile",
      "appearance",
      "security",
      "notifications",
      "people",
      "ai-chat",
      "work-zone",
      "dictation-language",
      "keychain",
    ]);
  });

  it("Bots off: Connections stays while the member has something to withdraw (#196)", () => {
    expect(ids(["connector.connect", "vault.use"], { connections: true, keychain: false })).toContain(
      "connections",
    );
  });

  it("Digest sits after Requests from people and leaves with automations (Bots off, 07.6-16)", () => {
    expect(ids([], nothingToKeep).slice(3, 6)).toEqual(["notifications", "people", "digest"]);
    expect(ids(["automation.create"], nothingToKeep)).not.toContain("digest");
  });

  it("keeping is per entry: keys never bring back AI chat or Connections", () => {
    expect(
      ids(["ai_chat.use", "connector.connect", "vault.use", "automation.create"], {
        connections: false,
        keychain: true,
      }),
    ).toEqual([
      "profile",
      "appearance",
      "security",
      "notifications",
      "people",
      "work-zone",
      "dictation-language",
      "keychain",
    ]);
  });

  it("Work Zone sits right after AI chat and leaves once starting sessions is decided off (07.13.1.1.3 D-05)", () => {
    const all = ids([], nothingToKeep);
    expect(all.slice(all.indexOf("ai-chat"), all.indexOf("ai-chat") + 2)).toEqual(["ai-chat", "work-zone"]);
    expect(ids(["work_session.create"], nothingToKeep)).toEqual([
      "profile",
      "appearance",
      "security",
      "notifications",
      "people",
      "digest",
      "ai-chat",
      "dictation-language",
      "connections",
      "keychain",
    ]);
    expect(ids(["work_session.create"], { connections: true, keychain: true })).not.toContain("work-zone");
  });

  it("Dictation language sits right after Work Zone and leaves once dictation is decided off (07.13.1.1.5 D-03)", () => {
    const all = ids([], nothingToKeep);
    expect(all.slice(all.indexOf("work-zone"), all.indexOf("work-zone") + 2)).toEqual([
      "work-zone",
      "dictation-language",
    ]);
    expect(ACCOUNT_SECTIONS.find((s) => s.id === "dictation-language")).toMatchObject({
      label: "Dictation language",
      href: "/settings/dictation-language",
      permission: "dictation.use",
    });
    expect(ids(["dictation.use"], { connections: true, keychain: true })).toEqual([
      "profile",
      "appearance",
      "security",
      "notifications",
      "people",
      "digest",
      "ai-chat",
      "work-zone",
      "connections",
      "keychain",
    ]);
  });
});

it("gates Web search and Search after Bot policy by their own organization permissions", () => {
  const position = SETTINGS_SECTIONS.findIndex((section) => section.id === "bot-policy");
  expect(SETTINGS_SECTIONS.slice(position + 1, position + 3)).toMatchObject([
    { id: "web-search", label: "Web search", href: "/settings/web-search", permission: "bot.manage" },
    { id: "search", label: "Search", href: "/settings/search", permission: "provider.manage" },
  ]);
});
