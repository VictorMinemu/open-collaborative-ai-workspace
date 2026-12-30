import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  AgentCard,
  AgentCardInput,
  AgentChannelComputer,
  AgentChannelComputerResponse,
  BUILTIN_TOOLS,
  COMPUTER_COPY,
  COMPUTER_FLAGS,
  COMPUTER_LIMITS,
  ComputerCardAction,
  ComputerCardView,
  isApprovableTool,
  isDangerousToolName,
  PLATFORM_OWNED_CARD_KINDS,
  TurnComputer,
} from "./index";

const id = randomUUID();
const computer = { id, name: "Office laptop", platform: "win32", connected: true, folders: true };

describe("ocw_computer (ADR-0185)", () => {
  it("is a platform tool that no reusable approval or dangerous-name rule covers", () => {
    expect(BUILTIN_TOOLS.computer).toBe("ocw_computer");
    expect(COMPUTER_FLAGS).toEqual({ untrustedOutput: false, sideEffecting: true });
    expect(isApprovableTool("ocw_computer")).toBe(false);
    expect(isDangerousToolName("ocw_computer")).toBe(false);
  });

  it("takes what is needed and one computer, never a path, a code or a person", () => {
    const base = { eventId: id, agentId: id };
    expect(AgentChannelComputer.safeParse({ ...base, need: "computer" }).success).toBe(true);
    expect(AgentChannelComputer.safeParse({ ...base, need: "folder", deviceId: id }).success).toBe(true);
    expect(AgentChannelComputer.safeParse({ ...base, need: "all" }).success).toBe(false);
    for (const extra of [{ path: "C:\\Users\\me" }, { userCode: "ABCD-EFGH" }, { userId: id }])
      expect(AgentChannelComputer.safeParse({ ...base, need: "folder", ...extra }).success).toBe(false);
  });

  it("answers with the card's step, the computers that are ready, or a refusal", () => {
    expect(
      AgentChannelComputerResponse.safeParse({ status: "waiting", step: "connect", messageId: id }).success,
    ).toBe(true);
    expect(
      AgentChannelComputerResponse.safeParse({ status: "connected", computers: [computer] }).success,
    ).toBe(true);
    expect(
      AgentChannelComputerResponse.safeParse({ status: "refused", code: "device_not_found" }).success,
    ).toBe(true);
    expect(AgentChannelComputerResponse.safeParse({ status: "refused", code: "whatever" }).success).toBe(
      false,
    );
  });

  it("a turn's computer is names and states only", () => {
    expect(TurnComputer.parse(computer)).toEqual(computer);
    expect(TurnComputer.safeParse({ ...computer, root: "/Users/me" }).success).toBe(false);
    expect(COMPUTER_LIMITS.perTurn).toBe(10);
  });
});

describe("the computer card (ADR-0185)", () => {
  const view = {
    state: "folder",
    need: "folder",
    language: "es",
    deviceId: id,
    deviceName: "Office laptop",
    creationId: null,
    projectName: null,
    error: null,
  };

  it("is platform-owned: an agent can never post it", () => {
    expect(PLATFORM_OWNED_CARD_KINDS).toContain("computer");
    const input = { kind: "computer", title: "x", fields: [], status: "info", actions: [], summary: "x" };
    expect(AgentCardInput.safeParse(input).success).toBe(false);
    const card = {
      kind: "computer",
      title: "x",
      fields: [],
      status: "pending",
      actions: [],
      version: 1,
      decision: null,
      updatedAt: new Date().toISOString(),
      platformOwned: true,
    };
    expect(AgentCard.parse({ ...card, computer: view }).computer).toEqual(view);
    expect(AgentCard.parse({ ...card, computer: null }).computer).toBeNull();
  });

  it("the view is closed: no path, no pairing code", () => {
    expect(ComputerCardView.safeParse(view).success).toBe(true);
    for (const extra of [{ path: "/Users/me" }, { userCode: "ABCD-EFGH" }, { folder: id }])
      expect(ComputerCardView.safeParse({ ...view, ...extra }).success).toBe(false);
  });

  it("the person's gestures: a folder by the device's own reference and name, never a path", () => {
    const folder = { action: "folder", deviceId: id, folder: id, name: "Invoices" };
    expect(ComputerCardAction.safeParse(folder).success).toBe(true);
    expect(ComputerCardAction.safeParse({ action: "decline" }).success).toBe(true);
    expect(ComputerCardAction.safeParse({ action: "continue", deviceId: id }).success).toBe(true);
    for (const name of ["/Users/me/Invoices", "C:\\Invoices", "..", ""])
      expect(ComputerCardAction.safeParse({ ...folder, name }).success, name).toBe(false);
    expect(ComputerCardAction.safeParse({ ...folder, path: "/x" }).success).toBe(false);
  });

  it("both languages say the same things", () => {
    expect(Object.keys(COMPUTER_COPY.es).sort()).toEqual(Object.keys(COMPUTER_COPY.en).sort());
    for (const [key, es] of Object.entries(COMPUTER_COPY.es)) {
      const en = COMPUTER_COPY.en[key as keyof typeof COMPUTER_COPY.en];
      expect(es.match(/\{\w+\}/g) ?? [], key).toEqual(en.match(/\{\w+\}/g) ?? []);
    }
  });
});
