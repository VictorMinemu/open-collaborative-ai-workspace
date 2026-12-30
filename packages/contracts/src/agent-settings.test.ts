import { describe, expect, it } from "vitest";
import {
  AgentChannelSettings,
  readSettingsChange,
  SETTINGS_OPERATIONS,
  SettingsChangeInput,
  settingsOperation,
} from "./agent-settings";

const ID = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const read = (input: unknown) => readSettingsChange(SettingsChangeInput.parse(input));
const change = (changes: unknown[]) =>
  AgentChannelSettings.safeParse({ eventId: ID, agentId: ID, action: "change", changes });

describe("settings by chat (ADR-0161)", () => {
  it("is a closed list: an operation, a field or an identity the list does not have is refused", () => {
    expect(change([{ op: "hr.managers.add", id: ID }]).success).toBe(false);
    expect(change([{ op: "company.ai_chat_web", path: "/api/v1/bot-policy" }]).success).toBe(false);
    expect(read({ op: "company.ai_chat_web", values: { webEnabled: true, planEnabled: true } })).toEqual({
      ok: false,
      fields: ["planEnabled"],
    });
    expect(read({ op: "company.work_zone_sessions", values: { allowFullAccess: true } }).ok).toBe(false);
    for (const op of SETTINGS_OPERATIONS)
      expect(op).not.toMatch(/key|secret|token|role|invit|member|policy|manager/);
  });

  it("refuses a notification setting it does not know instead of dropping it", () => {
    expect(read({ op: "me.notifications", values: { desktopEnabled: false, quietHours: "22-8" } })).toEqual({
      ok: false,
      fields: ["quietHours"],
    });
  });

  it("names the wrong fields, never their values", () => {
    const out = read({ op: "hr.settings", values: { calcDay: 99, timeZone: "Europe/Madrid" } });
    expect(out).toEqual({ ok: false, fields: ["calcDay"] });
    expect(read({ op: "hr.settings", values: {} }).ok).toBe(false);
  });

  it("asks for the id of a record exactly where the change has one", () => {
    expect(read({ op: "hr.group.update", values: { name: "Spain" } })).toEqual({ ok: false, fields: ["id"] });
    expect(read({ op: "hr.setup", id: ID, values: { preset: "A" } }).ok).toBe(false);
    expect(read({ op: "hr.group.update", id: ID, values: { name: "Spain" } })).toEqual({
      ok: true,
      change: { op: "hr.group.update", id: ID, values: { name: "Spain" } },
    });
  });

  it("reads time off in days, one half at the least", () => {
    expect(read({ op: "hr.time_off", values: { daysPerYear: 22.5 } })).toEqual({
      ok: true,
      change: { op: "hr.time_off", id: null, values: { type: "vacation", groupId: null, daysPerYear: 22.5 } },
    });
    expect(read({ op: "hr.time_off", values: { daysPerYear: 22.3 } }).ok).toBe(false);
    expect(read({ op: "hr.time_off", values: { type: "sick" } }).ok).toBe(false);
  });

  it("takes one area at a time and at most ten changes", () => {
    const web = { op: "company.ai_chat_web", values: { webEnabled: true } };
    const zone = { op: "me.time_zone", values: { timeZone: "Europe/Madrid" } };
    expect(change([web]).success).toBe(true);
    expect(change([web, zone]).success).toBe(false);
    expect(change([]).success).toBe(false);
    expect(change(Array(11).fill(zone)).success).toBe(false);
  });

  it("turns Pulse on, slows it down or stops it, and never touches its money (ADR-0184)", () => {
    const pulse = (values: unknown) => read({ op: "me.pulse", values });
    expect(pulse({ enabled: true })).toEqual({
      ok: true,
      change: { op: "me.pulse", id: null, values: { enabled: true } },
    });
    expect(pulse({ intervalMinutes: 180, start: "08:30" }).ok).toBe(true);
    expect(pulse({ enabled: false }).ok).toBe(true);
    for (const money of ["dailyMicros", "limit"])
      expect(pulse({ enabled: true, [money]: 1_000_000 })).toEqual({ ok: false, fields: [money] });
    expect(pulse({}).ok).toBe(false);
    expect(pulse({ enabled: false, start: "08:00" }).ok).toBe(false);
    expect(pulse({ intervalMinutes: 1 })).toEqual({ ok: false, fields: ["intervalMinutes"] });
  });

  it("starts, moves and finishes a follow-up by a day, and nothing that needs its page (ADR-0184)", () => {
    const id = "0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b";
    const create = (values: unknown) => read({ op: "follow_ups.create", values });
    expect(create({ what: "The supplier answers about the quote", date: "2031-01-09" })).toEqual({
      ok: true,
      change: {
        op: "follow_ups.create",
        id: null,
        values: { what: "The supplier answers about the quote", date: "2031-01-09" },
      },
    });
    expect(create({ what: "The supplier answers" })).toEqual({ ok: false, fields: ["date"] });
    expect(create({ what: "See https://example.test", date: "2031-01-09" })).toEqual({
      ok: false,
      fields: ["what"],
    });
    // A source, a check by a model and closing on its own are decided on the page.
    for (const field of ["source", "assessment", "requiresApproval", "criteria"])
      expect(create({ what: "The supplier answers", date: "2031-01-09", [field]: "private" })).toEqual({
        ok: false,
        fields: [field],
      });
    expect(read({ op: "follow_ups.change", id, values: { date: "2031-01-12" } }).ok).toBe(true);
    expect(read({ op: "follow_ups.change", id, values: { remindEveryDays: null } }).ok).toBe(true);
    expect(read({ op: "follow_ups.change", id, values: {} }).ok).toBe(false);
    expect(read({ op: "follow_ups.change", values: { date: "2031-01-12" } })).toEqual({
      ok: false,
      fields: ["id"],
    });
    expect(read({ op: "follow_ups.finish", id }).ok).toBe(true);
    expect(read({ op: "follow_ups.finish", id, values: { met: true } }).ok).toBe(false);
  });

  it("tells the agent how to write every change", () => {
    for (const op of SETTINGS_OPERATIONS) {
      const { help, area } = settingsOperation(op);
      expect(help.length).toBeGreaterThan(5);
      expect(help.length).toBeLessThanOrEqual(1000);
      expect(op.startsWith(`${area}.`)).toBe(true);
    }
  });
});
