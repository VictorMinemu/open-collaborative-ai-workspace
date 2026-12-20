import { randomUUID } from "node:crypto";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { FixedEntries, useAgentFixedEntries } from "./fixed-entries";

const nav = vi.hoisted(() => ({ pathname: "/agent" }));
vi.mock("next/navigation", () => ({ usePathname: () => nav.pathname, useRouter: () => ({}) }));
function Shortcuts({ id }: { id: string | null }) {
  return <FixedEntries entries={useAgentFixedEntries(id)} />;
}
const render = (id: string | null) =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <Shortcuts id={id} />
    </QueryClientProvider>,
  );
it("keeps both entries after Files, absent without a bot, with one active child", () => {
  const agentId = randomUUID(),
    item = randomUUID();
  for (const kind of ["follow-ups", "missions"]) {
    nav.pathname = `/agent/${agentId}/${kind}/${item}`;
    const out = render(agentId);
    expect(out).toContain('aria-label="Shortcuts"');
    expect(out.match(/aria-current="page"/g)).toHaveLength(1);
    expect(out.indexOf("agent-entry-files")).toBeLessThan(out.indexOf("agent-entry-follow-ups"));
    expect(out.indexOf("agent-entry-follow-ups")).toBeLessThan(out.indexOf("agent-entry-missions"));
    expect(render(null)).not.toMatch(/Follow-ups|Missions/);
  }
});
