import { randomUUID } from "node:crypto";
import type { PersonalWhatsAppStatus } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { FixedEntries, useAgentFixedEntries } from "./fixed-entries";

/**
 * Phase 34 (D-02, UI-SPEC § 4.1): the Agent section's WhatsApp entry. It sits in Tools right after Follow-ups when the
 * switch is on and the member may use it, or while a personal link exists (the withdrawal view, so Disconnect stays
 * reachable). Every other entry keeps its place.
 */
const nav = vi.hoisted(() => ({ pathname: "/agent" }));
const wa = vi.hoisted(() => ({ status: undefined as PersonalWhatsAppStatus | undefined }));
vi.mock("next/navigation", () => ({ usePathname: () => nav.pathname, useRouter: () => ({}) }));
vi.mock("@/components/messaging/personal/api", () => ({
  usePersonalStatus: () => ({ data: wa.status, reload: () => {} }),
}));

const status = (over: Partial<PersonalWhatsAppStatus> = {}): PersonalWhatsAppStatus => ({
  enabled: true,
  allowed: true,
  available: true,
  link: null,
  ...over,
});
const linked = (): PersonalWhatsAppStatus["link"] => ({
  id: randomUUID(),
  status: "connected",
  attention: null,
  masked: "•••• 123",
  lastSyncAt: null,
  scope: "chosen",
  suggest: false,
  historyDays: 14,
  retentionDays: 14,
  allowSend: false,
  sendByWords: false,
  chosenCount: 0,
  historyState: "idle",
  revision: 1,
  settingsRevision: 1,
});
function Shortcuts({ id }: { id: string | null }) {
  return <FixedEntries entries={useAgentFixedEntries(id)} />;
}
const render = (id: string | null) =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <Shortcuts id={id} />
    </QueryClientProvider>,
  );
const order = (out: string) => [...out.matchAll(/data-testid="(agent-entry-[a-z-]+)"/g)].map((m) => m[1]);
const BEFORE = [
  "agent-entry-approvals",
  "agent-entry-files",
  "agent-entry-scheduled",
  "agent-entry-meetings",
  "agent-entry-usage",
  "agent-entry-follow-ups",
  "agent-entry-missions",
  "agent-entry-public-replies",
];

beforeEach(() => {
  nav.pathname = "/agent";
  wa.status = undefined;
});

it("is absent while the status loads, and every existing entry keeps its order", () => {
  const agentId = randomUUID();
  expect(order(render(agentId))).toEqual(BEFORE);
});

it("appears right after Follow-ups when the switch is on and the member may use it", () => {
  const agentId = randomUUID();
  wa.status = status();
  const out = render(agentId);
  expect(order(out)).toEqual([...BEFORE.slice(0, 6), "agent-entry-whatsapp", ...BEFORE.slice(6)]);
  expect(out).toContain(`href="/agent/${agentId}/whatsapp"`);
  expect(out).toContain('aria-label="WhatsApp"');
});

it("appears while a link exists even with the switch off, so Disconnect stays reachable", () => {
  const agentId = randomUUID();
  wa.status = status({ enabled: false, allowed: false, link: linked() });
  expect(order(render(agentId))).toContain("agent-entry-whatsapp");
});

it("is absent when the switch is off or the member may not use it, and without an agent", () => {
  const agentId = randomUUID();
  wa.status = status({ enabled: false });
  expect(render(agentId)).not.toContain("agent-entry-whatsapp");
  wa.status = status({ allowed: false });
  expect(render(agentId)).not.toContain("agent-entry-whatsapp");
  wa.status = status();
  expect(render(null)).not.toContain("agent-entry-whatsapp");
});

it("is the active page on /agent/<botId>/whatsapp and opens Tools", () => {
  const agentId = randomUUID();
  wa.status = status();
  nav.pathname = `/agent/${agentId}/whatsapp`;
  const out = render(agentId);
  expect(out.match(/aria-current="page"/g)).toHaveLength(1);
  expect(out).toMatch(
    /data-testid="agent-entry-whatsapp"[^>]*aria-current="page"|aria-current="page"[^>]*data-testid="agent-entry-whatsapp"/,
  );
  expect(out).toContain('aria-expanded="true"');
});
