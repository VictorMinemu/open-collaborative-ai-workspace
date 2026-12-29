import { EventTypes } from "@ocw/contracts";
import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { refreshWorkspaceStatus } from "@/lib/use-live-session";
import { CompactToolRowView } from "./timeline-rows";
import { WorkspaceMcpStatus } from "./workspace-mcp-status";

type ControlSurfaceModule = typeof import("./control-surface");
vi.mock("./control-surface", async (original) => {
  const real = await original<ControlSurfaceModule>();
  return {
    ...real,
    useSheetSurface: () => true,
    ControlSurface: ({ trigger, children }: { trigger: ReactElement; children: ReactNode }) => (
      <>
        {trigger}
        {children}
      </>
    ),
  };
});
it("exposes only granted operations on the accessible phone control with no settings or manual token path", () => {
  const html = renderToStaticMarkup(
    <WorkspaceMcpStatus view={{ status: "available", operations: ["chat:read", "memory:propose"] }} />,
  );
  expect(html).toContain('aria-label="Tandem tools"');
  expect(html).toContain('aria-label="Tool availability"');
  expect(html).toContain('tabindex="-1"');
  expect(html).toContain("2 operations");
  const summary = html.split("</section>")[0];
  expect(summary).toContain("Available for your current prompt");
  expect(summary).not.toContain("<li");
  expect(html).toContain("Read conversations");
  expect(
    renderToStaticMarkup(
      <WorkspaceMcpStatus view={{ status: "available", operations: ["identity:read"] }} />,
    ),
  ).toContain("1 operation<");
  expect(html).toContain("Propose memory changes");
  expect(html).not.toContain("Post messages");
  expect(html).toContain("max-sm:min-h-11");
  expect(html).not.toContain("token");
  expect(renderToStaticMarkup(<WorkspaceMcpStatus view={{ status: "unsupported" }} />)).toContain(
    "Update the runtime to use Tandem tools.",
  );
  expect(renderToStaticMarkup(<WorkspaceMcpStatus view={{ status: "unavailable" }} />)).toContain(
    "These tools are unavailable for this session.",
  );
  expect(renderToStaticMarkup(<WorkspaceMcpStatus view={undefined} />)).toBe("");
});
it("uses fixed labels even for expanded rows with stray private output", () => {
  const row = (summary: string, ok = true) =>
    renderToStaticMarkup(
      <CompactToolRowView
        open
        onToggle={() => {}}
        item={{
          kind: "tool",
          key: "1",
          at: "2026-12-13T00:00:00Z",
          name: "mcp__ocw__memory",
          summary: "private-marker",
          done: { ok, summary, output: "private-marker" },
        }}
      />,
    );
  expect(row("pending")).toContain("Waiting for approval");
  expect(row("denied", false)).toContain("Not allowed");
  expect(row("unknown", false)).toContain("Outcome unknown");
  expect(row("private-marker")).not.toContain("private-marker");
});
it("revalidates status at prompt, permissions and connection boundaries and after unknown delivery", () => {
  for (const type of [EventTypes.promptUpdated, EventTypes.workSessionUpdated])
    expect(refreshWorkspaceStatus(type, {})).toBe(true);
  expect(
    refreshWorkspaceStatus(EventTypes.workSessionEvent, {
      event: { type: "tool.completed", summary: "unknown" },
    }),
  ).toBe(true);
  expect(refreshWorkspaceStatus(EventTypes.workSessionEvent, { event: { type: "assistant.message" } })).toBe(
    false,
  );
});
