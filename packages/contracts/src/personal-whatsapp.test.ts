import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  PersonalChatsPage,
  PersonalChatsQuery,
  PersonalCodeFrame,
  PersonalCodeRead,
  PersonalDisconnected,
  PersonalDraftEdit,
  PersonalLinkRequest,
  PersonalLinkView,
  PersonalOrgSettings,
  PersonalOrgSettingsUpdate,
  PersonalPairChallenge,
  PersonalPairCodeRequest,
  PersonalPairRequest,
  PersonalScopeRequest,
  PersonalSendView,
  PersonalSettingsPatch,
  PersonalWhatsAppStatus,
} from "./personal-whatsapp";

const now = new Date().toISOString();
const link = {
  id: randomUUID(),
  status: "connected",
  attention: null,
  masked: "•••• 274",
  lastSyncAt: now,
  scope: "chosen",
  suggest: false,
  historyDays: 14,
  retentionDays: 14,
  allowSend: false,
  chosenCount: 3,
  historyState: "done",
  revision: 4,
  settingsRevision: 2,
};

describe("personal WhatsApp DTOs (D-01, D-02, D-06)", () => {
  it("parses the status the member reads, and nothing else", () => {
    expect(
      PersonalWhatsAppStatus.parse({ enabled: true, allowed: true, available: true, link: null }),
    ).toMatchObject({ link: null });
    expect(
      PersonalWhatsAppStatus.parse({ enabled: true, allowed: true, available: true, link }),
    ).toBeTruthy();
    expect(PersonalLinkView.safeParse({ ...link, attention: "already_linked" }).success).toBe(true);
    expect(PersonalLinkView.safeParse({ ...link, attention: "somewhere-else" }).success).toBe(false);
    expect(PersonalLinkView.safeParse({ ...link, ownerUserId: randomUUID() }).success).toBe(false);
    expect(
      PersonalWhatsAppStatus.safeParse({ enabled: true, allowed: true, available: true, link: null, x: 1 })
        .success,
    ).toBe(false);
  });

  it("needs the risk acknowledged and allows a suggestion only for chosen chats", () => {
    expect(PersonalLinkRequest.parse({ scope: "chosen", riskAcknowledged: true })).toMatchObject({
      scope: "chosen",
    });
    expect(
      PersonalLinkRequest.safeParse({ scope: "chosen", suggest: true, riskAcknowledged: true }).success,
    ).toBe(true);
    expect(
      PersonalLinkRequest.safeParse({ scope: "all", suggest: true, riskAcknowledged: true }).success,
    ).toBe(false);
    expect(
      PersonalLinkRequest.safeParse({ scope: "none", suggest: false, riskAcknowledged: true }).success,
    ).toBe(true);
    expect(PersonalLinkRequest.safeParse({ scope: "chosen" }).success).toBe(false);
    expect(PersonalLinkRequest.safeParse({ scope: "chosen", riskAcknowledged: false }).success).toBe(false);
    expect(
      PersonalLinkRequest.safeParse({ scope: "chosen", riskAcknowledged: true, expectedRevision: 3 }).success,
    ).toBe(true);
    expect(
      PersonalLinkRequest.safeParse({
        scope: "chosen",
        riskAcknowledged: true,
        retentionDays: 7,
        historyDays: 14,
      }).success,
    ).toBe(false);
    expect(
      PersonalLinkRequest.safeParse({ scope: "chosen", riskAcknowledged: true, retentionDays: 31 }).success,
    ).toBe(false);
    expect(
      PersonalLinkRequest.safeParse({ scope: "chosen", riskAcknowledged: true, userId: randomUUID() })
        .success,
    ).toBe(false);
  });

  it("normalises the pairing number and refuses anything that is not 7 to 15 digits", () => {
    expect(PersonalPairRequest.parse({ expectedRevision: 2 })).toEqual({ expectedRevision: 2 });
    for (const [input, digits] of [
      ["+34 655 918 274", "34655918274"],
      ["34-655-918-274", "34655918274"],
      ["+1 202 555 0143", "12025550143"],
      ["4915112345", "4915112345"],
    ])
      expect(PersonalPairCodeRequest.parse({ expectedRevision: 2, phone: input }).phone).toBe(digits);
    for (const phone of [
      "",
      "+",
      "123456",
      "1234567890123456",
      "+34 6a5 918 274",
      "0034655918274",
      "++34655918274",
    ])
      expect(PersonalPairCodeRequest.safeParse({ expectedRevision: 2, phone }).success).toBe(false);
    const refused = PersonalPairCodeRequest.safeParse({ expectedRevision: 2, phone: "+34 655 918 27x" });
    expect(JSON.stringify(refused.error?.issues)).not.toMatch(/655|918/);
    expect(
      PersonalPairCodeRequest.safeParse({ expectedRevision: 2, phone: "34655918274", x: 1 }).success,
    ).toBe(false);
  });

  it("carries the challenge, the code frame and the code read", () => {
    const challenge = { challengeId: randomUUID(), expiresAt: now, epoch: 3 };
    expect(PersonalPairChallenge.parse({ ...challenge, method: "code" })).toMatchObject({ method: "code" });
    expect(PersonalPairChallenge.safeParse({ ...challenge, method: "sms" }).success).toBe(false);
    expect(PersonalCodeRead.parse({ expectedRevision: 2, challengeId: randomUUID(), epoch: 3 })).toBeTruthy();
    expect(PersonalCodeFrame.parse({ code: "ABCD2EFG", expiresAt: now })).toBeTruthy();
    expect(PersonalCodeFrame.safeParse({ code: "ABCD-EFG", expiresAt: now }).success).toBe(false);
    expect(PersonalCodeFrame.safeParse({ code: "ABCD2EFG", expiresAt: now, phone: "1" }).success).toBe(false);
    expect(
      PersonalDisconnected.parse({
        status: { enabled: true, allowed: true, available: true, link },
        remote: "unconfirmed",
      }),
    ).toBeTruthy();
    expect(
      PersonalDisconnected.safeParse({
        status: { enabled: true, allowed: true, available: true, link },
        remote: "not_requested",
      }).success,
    ).toBe(false);
  });

  it("bounds the scope request, the chats page and the settings patch", () => {
    const ids = Array.from({ length: 500 }, () => randomUUID());
    expect(PersonalScopeRequest.parse({ expectedRevision: 1, mode: "chosen", chats: ids })).toBeTruthy();
    expect(
      PersonalScopeRequest.safeParse({ expectedRevision: 1, mode: "chosen", chats: [...ids, randomUUID()] })
        .success,
    ).toBe(false);
    expect(
      PersonalScopeRequest.safeParse({ expectedRevision: 1, mode: "chosen", chats: [ids[0], ids[0]] })
        .success,
    ).toBe(false);
    expect(
      PersonalScopeRequest.parse({ expectedRevision: 1, mode: "none", chats: [], dryRun: true }).dryRun,
    ).toBe(true);
    expect(
      PersonalScopeRequest.safeParse({
        expectedRevision: 1,
        mode: "chosen",
        chats: ["34655918274@s.whatsapp.net"],
      }).success,
    ).toBe(false);
    expect(PersonalChatsQuery.parse({})).toEqual({ filter: "all" });
    expect(PersonalChatsQuery.parse({ q: " Equipo ", filter: "groups" })).toEqual({
      q: "Equipo",
      filter: "groups",
    });
    expect(PersonalChatsQuery.safeParse({ filter: "contacts" }).success).toBe(false);
    const row = {
      id: randomUUID(),
      name: "Equipo producto",
      group: true,
      lastAt: now,
      allowed: true,
      suggested: false,
      hasMessages: true,
    };
    expect(PersonalChatsPage.parse({ chats: [row], nextCursor: null, total: 1 })).toBeTruthy();
    expect(
      PersonalChatsPage.safeParse({ chats: [{ ...row, jid: "1@g.us" }], nextCursor: null, total: 1 }).success,
    ).toBe(false);
    expect(PersonalSettingsPatch.safeParse({ expectedRevision: 1 }).success).toBe(false);
    expect(PersonalSettingsPatch.parse({ expectedRevision: 1, allowSend: true })).toBeTruthy();
    expect(
      PersonalSettingsPatch.safeParse({ expectedRevision: 1, historyDays: 30, retentionDays: 14 }).success,
    ).toBe(false);
  });

  it("bounds the send view and the draft edit, and the admin settings carry a count only", () => {
    const digest = "a".repeat(64);
    expect(
      PersonalSendView.parse({
        chatName: "Nacho",
        group: false,
        body: "Hola",
        digest,
        tainted: true,
        edited: false,
        state: "pending",
        reason: null,
      }),
    ).toBeTruthy();
    expect(PersonalDraftEdit.parse({ body: "Vale, mañana", expectedDigest: digest })).toBeTruthy();
    expect(PersonalDraftEdit.safeParse({ body: "   ", expectedDigest: digest }).success).toBe(false);
    expect(PersonalDraftEdit.safeParse({ body: "x".repeat(4097), expectedDigest: digest }).success).toBe(
      false,
    );
    expect(PersonalDraftEdit.safeParse({ body: "ok", expectedDigest: "abc" }).success).toBe(false);
    expect(
      PersonalOrgSettings.parse({ enabled: false, revision: 1, available: true, linkedCount: 0 }),
    ).toBeTruthy();
    expect(
      PersonalOrgSettings.safeParse({
        enabled: false,
        revision: 1,
        available: true,
        linkedCount: 0,
        members: [],
      }).success,
    ).toBe(false);
    expect(PersonalOrgSettingsUpdate.parse({ expectedRevision: 1, enabled: true })).toBeTruthy();
    expect(PersonalOrgSettingsUpdate.safeParse({ enabled: true }).success).toBe(false);
  });

  it("no response DTO has a phone field", () => {
    for (const schema of [
      PersonalWhatsAppStatus,
      PersonalLinkView,
      PersonalPairChallenge,
      PersonalCodeFrame,
      PersonalDisconnected,
      PersonalChatsPage,
      PersonalSendView,
      PersonalOrgSettings,
    ])
      expect(JSON.stringify(z.toJSONSchema(schema, { io: "output" }))).not.toMatch(/phone|jid/i);
  });
});
