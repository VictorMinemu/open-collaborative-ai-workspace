import { randomUUID } from "node:crypto";
import type { MyPulseView } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { PulsePanel } from "./background/pulse-panel";
import { FixedEntries, useAgentFixedEntries } from "./fixed-entries";
import { resolveAgentRoute } from "./model";

/** ADR-0198: where a person finds their Pulse. Only once the company is known to have it. */
const nav = vi.hoisted(() => ({ pathname: "/agent" }));
const mine = vi.hoisted(() => ({ data: undefined as MyPulseView | undefined, isPending: false }));
vi.mock("next/navigation", () => ({ usePathname: () => nav.pathname, useRouter: () => ({}) }));
vi.mock("@/lib/my-pulse-queries", async (original) => ({
  ...(await original<typeof import("@/lib/my-pulse-queries")>()),
  useMyPulse: () => mine,
}));
vi.mock("./background/pulse-settings", () => ({ PulseSettings: () => <p>the earlier checks</p> }));

const agentId = randomUUID();
const html = (node: ReactNode) =>
  renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>);
function Shortcuts() {
  return <FixedEntries entries={useAgentFixedEntries(agentId)} />;
}
const panel = () => html(<PulsePanel agentId={agentId} agentName="Nova" />);
beforeEach(() => {
  nav.pathname = "/agent";
  mine.data = undefined;
  mine.isPending = false;
});

it("has an entry after Jobs, and is the active page on its own route", () => {
  mine.data = { missing: "soon", pulse: null };
  nav.pathname = `/agent/${agentId}/pulse`;
  const out = html(<Shortcuts />);
  const order = [...out.matchAll(/data-testid="agent-entry-([a-z-]+)"/g)].map((m) => m[1]);
  expect(order[order.indexOf("scheduled") + 1]).toBe("pulse");
  expect(out.match(/aria-current="page"/g)).toHaveLength(1);
  expect(out).toContain(`href="/agent/${agentId}/pulse"`);
  expect(resolveAgentRoute([agentId, "pulse"])).toEqual({ kind: "pulse", botId: agentId });
  expect(resolveAgentRoute([agentId, "pulse", "more"])).toEqual({ kind: "unknown" });
});

it("shows nothing of it while unknown, and the earlier checks where the company has not turned it on", () => {
  expect(html(<Shortcuts />)).not.toContain("agent-entry-pulse");
  mine.isPending = true;
  expect(panel()).toBe("");
  mine.isPending = false;
  mine.data = { missing: "company_off", pulse: null };
  expect(html(<Shortcuts />)).not.toContain("agent-entry-pulse");
  expect(panel()).toContain("the earlier checks");
  mine.data = { missing: "soon", pulse: null };
  expect(panel()).toContain(`/agent/${agentId}/pulse`);
  expect(panel()).not.toContain("the earlier checks");
});
