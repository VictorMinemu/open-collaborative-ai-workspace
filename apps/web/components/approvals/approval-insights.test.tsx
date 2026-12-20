import { renderToStaticMarkup as render } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ScheduleToolOptions } from "@/components/automations/scheduled-tool-options";
import { ConnectorPreferenceRow } from "@/components/connectors/connector-preferences";
import { ObservationPeriod, ReliabilityRows, StatisticsRows } from "./approval-insights";

import { ApprovalDeviceAlerts } from "./approval-permissions";

const counts = {
  approved: 49,
  rejected: 1,
  edited: 1,
  failed: 0,
  undone: 0,
  positive: 8,
  negative: 0,
  predicted: 14,
  averageDecisionMs: 2570,
};
const tool = "m12345678__write_note";
describe("approval alerts in the desktop app", () => {
  it("points to native notification settings without directing a desktop user to install a web app", () => {
    const html = render(<ApprovalDeviceAlerts desktop />);
    expect(html).toContain('href="/settings/notifications"');
    expect(html).toContain("desktop app");
    expect(html).toContain("Do not disturb");
    expect(html).not.toContain("approval-push-control");
  });
});

describe("readable approval outcomes", () => {
  it("puts successful unchanged actions first and never suggests a rule without enough evidence", () => {
    const item = {
      ...counts,
      action: "send" as const,
      cases: 50,
      good: 48,
      lowerBound: 0.75,
      recommend: false,
    };
    const html = render(<ReliabilityRows items={[item]} />);
    expect(html).toContain("Send messages");
    expect(html).toContain("48 of 50");
    expect(html).toContain("without changes");
    expect(html).not.toContain("Consider");
    expect(render(<ReliabilityRows items={[{ ...item, recommend: true }]} />)).toContain("Consider");
    expect(render(<ReliabilityRows items={[]} />)).not.toContain("NaN");
  });
  it("keeps the shadow period advisory on either side of day fourteen", () => {
    const first = render(<ObservationPeriod daysLeft={14} />);
    expect(first).toContain("14 days");
    const last = render(<ObservationPeriod daysLeft={0} />);
    expect(last).toContain("still");
    expect(last).not.toContain("<button");
  });
  it("separates groupings and reports failures after approval without per-person rankings", () => {
    const html = render(
      <StatisticsRows
        group="action"
        items={[
          { ...counts, group: "action", label: "Send messages" },
          { ...counts, group: "tool", label: tool },
        ]}
      />,
    );
    for (const word of ["Send messages", "Approved", "Rejected", "Edited", "Failed", "2.6 s"])
      expect(html).toContain(word);
    expect(html).not.toContain(tool);
  });
  it("keeps locked connector defaults, displays the named tool and hides an unavailable allow choice", () => {
    const item = {
      tool,
      preference: "default" as const,
      locked: true,
      asksByDefault: true,
      mayAllow: false,
      version: 0,
    };
    const html = render(<ConnectorPreferenceRow item={item} busy={false} onChange={() => {}} />);
    expect(html).toContain("write_note");
    expect(html).toContain("organization");
    expect(html).not.toContain('value="allow"');
    expect(
      render(
        <ConnectorPreferenceRow
          item={{ ...item, locked: false, mayAllow: true }}
          busy={false}
          onChange={() => {}}
        />,
      ),
    ).toContain('value="allow"');
  });
  it("shows a choice for each named tool and leaves them unchecked on a fresh schedule", () => {
    const tools = [{ tool, connector: "Notes" }];
    const html = render(<ScheduleToolOptions tools={tools} selected={[]} onChange={() => {}} />);
    expect(html).toContain("Notes");
    expect(html).toContain("write_note");
    expect(html).not.toContain('checked=""');
    expect(render(<ScheduleToolOptions tools={tools} selected={[tool]} onChange={() => {}} />)).toContain(
      'checked=""',
    );
  });
});
