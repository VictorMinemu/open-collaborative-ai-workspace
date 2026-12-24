import type { CoordinationCase, PreparationStatus } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { useAssistance } from "./assistance";
import { language } from "./language";
import { activateBriefs, briefKey, dispatchBriefs } from "./proactive-briefs";

vi.mock("@/lib/realtime", () => ({ useTopic: () => {} }));

it("shows the private chat only for the approved window and keeps the subject out of other chats", async () => {
  const qc = new QueryClient();
  const key = briefKey("org/me", "me", "agent");
  const item: CoordinationCase = {
    id: "case",
    recipientId: "me",
    senderId: "sender",
    version: 1,
    kind: "request",
    state: "requested",
    subject: "Private delivery details",
    dueAt: null,
    events: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const grant: PreparationStatus = {
    window: { id: "window", agentId: "agent" },
    active: true,
    remaining: 2,
    expiresAt: new Date(Date.now() + 30000).toISOString(),
    briefs: [{ caseId: item.id, version: 1, deadline: "overlap", preparedAt: item.createdAt }],
  };
  const source = ["coordination", "org/me", "preparation", "me", "agent"];
  qc.setQueryData(source, grant);
  function Panel({ embedded }: { embedded: boolean }) {
    return useAssistance("org/me", "me", "agent", true, true, [item], language(false), embedded).panel;
  }
  const render = (embedded: boolean) =>
    renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <Panel embedded={embedded} />
      </QueryClientProvider>,
    );
  expect(render(true)).toBe("");
  expect(render(false)).toContain("Another deadline");
  expect(render(false)).not.toContain("Unsent draft");
  activateBriefs(qc, key, grant);
  await dispatchBriefs(qc, key, grant, [item], async () => ({ chat: { id: "chat" } }));
  expect(render(false)).toContain(item.subject);
  expect(render(true)).toContain("/agent/agent/c/chat?request=case");
  expect(render(true)).not.toContain(item.subject);
  qc.setQueryData(source, { ...grant, window: { id: "replacement", agentId: "agent" } });
  expect(render(true)).toBe("");
  expect(render(false)).not.toContain("/agent/agent/c/chat");
  qc.clear();
});
