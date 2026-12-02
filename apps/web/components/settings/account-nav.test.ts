import type { Permission } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { accountSections } from "./account-nav";

const ids = (grainsOff: readonly Permission[], keep: { connections: boolean; keychain: boolean }) =>
  accountSections((p) => grainsOff.includes(p), keep).map((s) => s.id);

const nothingToKeep = { connections: false, keychain: false };

describe("Settings › Account entries (07.3 module gating, 07.4 withdrawal: #196 and the 07.4 verification warning)", () => {
  it("everything is listed while every grain is on", () => {
    expect(ids([], nothingToKeep)).toEqual([
      "profile",
      "security",
      "notifications",
      "digest",
      "ai-chat",
      "work-zone",
      "connections",
      "keychain",
    ]);
  });

  it("Bots off with nothing of the member's own: Connections and Keychain leave", () => {
    expect(ids(["connector.connect", "vault.use", "automation.create"], nothingToKeep)).toEqual([
      "profile",
      "security",
      "notifications",
      "ai-chat",
      "work-zone",
    ]);
  });

  it("Bots off: Keychain stays while the member has keys to manage, so they can find and delete them", () => {
    expect(
      ids(["connector.connect", "vault.use", "automation.create"], { connections: false, keychain: true }),
    ).toEqual(["profile", "security", "notifications", "ai-chat", "work-zone", "keychain"]);
  });

  it("Bots off: Connections stays while the member has something to withdraw (#196)", () => {
    expect(ids(["connector.connect", "vault.use"], { connections: true, keychain: false })).toContain(
      "connections",
    );
  });

  it("Digest sits after Notifications and leaves with automations (Bots off, 07.6-16)", () => {
    expect(ids([], nothingToKeep).slice(2, 4)).toEqual(["notifications", "digest"]);
    expect(ids(["automation.create"], nothingToKeep)).not.toContain("digest");
  });

  it("keeping is per entry: keys never bring back AI chat or Connections", () => {
    expect(
      ids(["ai_chat.use", "connector.connect", "vault.use", "automation.create"], {
        connections: false,
        keychain: true,
      }),
    ).toEqual(["profile", "security", "notifications", "work-zone", "keychain"]);
  });

  it("Work Zone sits right after AI chat and leaves once starting sessions is decided off (07.13.1.1.3 D-05)", () => {
    const all = ids([], nothingToKeep);
    expect(all.slice(all.indexOf("ai-chat"), all.indexOf("ai-chat") + 2)).toEqual(["ai-chat", "work-zone"]);
    expect(ids(["work_session.create"], nothingToKeep)).toEqual([
      "profile",
      "security",
      "notifications",
      "digest",
      "ai-chat",
      "connections",
      "keychain",
    ]);
    expect(ids(["work_session.create"], { connections: true, keychain: true })).not.toContain("work-zone");
  });
});
