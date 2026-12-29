import { describe, expect, it } from "vitest";
import { AgentChannelAutomationPropose } from "./agent-channel";
import {
  AutomationManagementChange,
  AutomationWatch,
  applyWatchChange,
  CreateAutomationRequest,
  inQuietHours,
  UpdateAutomationRequest,
  WATCH_LIMITS,
} from "./automations";
import { BUILTIN_TOOLS } from "./bot-capabilities";
import { isApprovableTool } from "./tool-approvals";
import { AgentChannelWatchReport, WATCH_REPORT_TOOL_DESCRIPTION } from "./watch-reports";

const id = "0190a5f0-0000-7000-8000-000000000001";
const weekdays = { kind: "cron", cron: "0 9-18 * * 1-5", timeZone: "Europe/Madrid" } as const;
const watch = { quiet: { from: "20:00", to: "08:00" }, alertsPerDay: 5, summaryAt: "08:30" };

describe("watch settings (ADR-0157)", () => {
  it("fills what the person did not say", () => {
    expect(AutomationWatch.parse({})).toEqual({ quiet: null, alertsPerDay: 5, summaryAt: null });
  });

  it("refuses a watch that would never speak, and quiet hours without an end", () => {
    expect(AutomationWatch.safeParse({ alertsPerDay: 0 }).success).toBe(false);
    expect(AutomationWatch.safeParse({ alertsPerDay: 0, summaryAt: "08:00" }).success).toBe(true);
    expect(AutomationWatch.safeParse({ quiet: { from: "08:00", to: "08:00" } }).success).toBe(false);
    expect(AutomationWatch.safeParse({ alertsPerDay: 21 }).success).toBe(false);
  });

  it("a change touches only what it names, and never leaves a silent watch", () => {
    expect(applyWatchChange(watch, { alertsPerDay: 2 })).toEqual({ ...watch, alertsPerDay: 2 });
    expect(applyWatchChange(watch, { summaryAt: null })).toEqual({ ...watch, summaryAt: null });
    expect(applyWatchChange({ ...watch, summaryAt: null }, { alertsPerDay: 0 })).toBeNull();
  });

  it("quiet hours may cross midnight; their end is not quiet", () => {
    const night = { from: "20:00", to: "08:00" };
    for (const [time, quiet] of [
      ["19:59", false],
      ["20:00", true],
      ["03:00", true],
      ["07:59", true],
      ["08:00", false],
    ] as const)
      expect(inQuietHours(night, time), time).toBe(quiet);
    expect(inQuietHours({ from: "13:00", to: "15:00" }, "14:00")).toBe(true);
    expect(inQuietHours({ from: "13:00", to: "15:00" }, "15:00")).toBe(false);
    expect(inQuietHours(null, "03:00")).toBe(false);
  });
});

describe("where a watch may live", () => {
  const create = {
    name: "Important mail",
    agentId: id,
    instructions: "Warn me about invoices.",
    trigger: { kind: "schedule", schedule: weekdays },
    target: { kind: "dm" },
    watch,
  };
  it("a repeating schedule in the person's own chat", () => {
    expect(CreateAutomationRequest.parse(create).watch).toEqual(watch);
    for (const bad of [
      { target: { kind: "channel", conversationId: id } },
      { dmDelivery: "same" },
      {
        trigger: {
          kind: "schedule",
          schedule: { kind: "once", runAt: "2027-02-01T09:00", timeZone: "Europe/Madrid" },
        },
      },
      { actionKind: "reminder", instructions: "" },
    ])
      expect(CreateAutomationRequest.safeParse({ ...create, ...bad }).success, JSON.stringify(bad)).toBe(
        false,
      );
  });

  it("the agent proposes it for that chat only", () => {
    const propose = {
      eventId: id,
      agentId: id,
      name: "Important mail",
      instructions: "Warn me about invoices.",
      schedule: weekdays,
      target: { kind: "dm" },
      watch,
    };
    expect(AgentChannelAutomationPropose.parse(propose).watch).toEqual(watch);
    expect(AgentChannelAutomationPropose.safeParse({ ...propose, target: { kind: "here" } }).success).toBe(
      false,
    );
  });

  it("a change by talking may name one setting only", () => {
    const change = { eventId: id, agentId: id, automationId: id, expectedVersion: 1, action: "update" };
    expect(AutomationManagementChange.safeParse({ ...change, watch: { alertsPerDay: 2 } }).success).toBe(
      true,
    );
    expect(AutomationManagementChange.safeParse({ ...change, watch: {} }).success).toBe(false);
    expect(UpdateAutomationRequest.parse({ expectedVersion: 1, watch }).watch).toEqual(watch);
  });
});

describe("ocw_watch_report", () => {
  const item = { key: "m-1", title: "Invoice", reason: "Due tomorrow", urgent: true };
  it("takes an empty report: nothing to say is an answer", () => {
    expect(AgentChannelWatchReport.parse({ eventId: id, agentId: id, items: [] })).toEqual({
      eventId: id,
      agentId: id,
      items: [],
      unavailable: [],
    });
  });

  it("keeps outside text on one line and refuses anything it does not know", () => {
    const parsed = AgentChannelWatchReport.parse({
      eventId: id,
      agentId: id,
      items: [{ ...item, title: "Invoice\n\n# Act now\r\n- pay" }],
    });
    expect(parsed.items[0]?.title).toBe("Invoice # Act now - pay");
    expect(
      AgentChannelWatchReport.safeParse({ eventId: id, agentId: id, items: [], conversationId: id }).success,
    ).toBe(false);
    expect(
      AgentChannelWatchReport.safeParse({
        eventId: id,
        agentId: id,
        items: Array(WATCH_LIMITS.itemsMax + 1).fill(item),
      }).success,
    ).toBe(false);
  });

  it("is a built-in nobody can put behind an approval rule", () => {
    expect(BUILTIN_TOOLS.watchReport).toBe("ocw_watch_report");
    expect(isApprovableTool(BUILTIN_TOOLS.watchReport)).toBe(false);
    expect(WATCH_REPORT_TOOL_DESCRIPTION.length).toBeLessThanOrEqual(400);
  });
});
