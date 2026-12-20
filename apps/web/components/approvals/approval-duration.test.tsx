import { renderToStaticMarkup as render } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ApprovalDuration, ApprovalPrediction, scopeRequest } from "./approval-duration";

describe("durations in the confirmation", () => {
  it("shows exactly the choices the person is allowed to make, with Once selected", () => {
    const html = render(<ApprovalDuration scopes={["task", "hour"]} value="once" onChange={() => {}} />);
    expect(html).toContain("Allow this exact action");
    expect(html).toContain("This task");
    expect(html).toContain("For 1 hour");
    expect(html).not.toContain("Always");
    expect(html.match(/checked=""/g)).toHaveLength(1);
    expect(html).toMatch(/checked="" value="once"|value="once" checked=""/);
    expect(render(<ApprovalDuration scopes={[]} value="once" onChange={() => {}} />)).toBe("");
  });
  it("explains revocation and only sends a chosen duration on an affirmative decision", () => {
    expect(render(<ApprovalDuration scopes={["always"]} value="always" onChange={() => {}} />)).toContain(
      "revoke",
    );
    expect(scopeRequest("approved", "once")).toEqual({});
    expect(scopeRequest("denied", "always")).toEqual({});
    expect(scopeRequest("approved", "hour")).toEqual({ scope: "hour" });
  });
  it("shows a simulation as a historical observation, never as an action", () => {
    const html = render(<ApprovalPrediction shadow={{ wouldApprove: true, reason: "eligible" }} />);
    expect(html).toContain("would have");
    expect(html).toContain("still");
    expect(html).not.toContain("<button");
    expect(render(<ApprovalPrediction shadow={{ wouldApprove: false, reason: "incidents" }} />)).toContain(
      "failures",
    );
    expect(render(<ApprovalPrediction shadow={{ wouldApprove: false, reason: "excluded" }} />)).toContain(
      "review",
    );
  });
});
