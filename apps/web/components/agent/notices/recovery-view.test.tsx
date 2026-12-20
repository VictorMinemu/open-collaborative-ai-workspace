import { randomUUID } from "node:crypto";
import { BACKGROUND_ATTENTION, type Notice, type NoticeRecovery } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { NoticeRow } from "./notice-row";
import { noticeToastPlan } from "./notice-toasts";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
const item: NoticeRecovery = {
  action: { kind: "reconnect", serverId: randomUUID() },
  cause: "connection_lost",
  work: "Supplier review",
  integration: "Accounts mail",
  target: { kind: "automation", automationId: randomUUID() },
};
const notice: Notice = {
  id: randomUUID(),
  kind: "automation.paused",
  source: "automation",
  agentId: randomUUID(),
  title: "SECRET_CANARY",
  body: "PRIVATE_BODY",
  link: item.target,
  recovery: item,
  state: "open",
  silent: false,
  snoozedUntil: null,
  seenAt: null,
  doneAt: null,
  createdAt: new Date().toISOString(),
};
const markup = (recovery: NoticeRecovery | null, checking = false) =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <NoticeRow notice={{ ...notice, recovery }} tab="open" checking={checking} />
    </QueryClientProvider>,
  );
it("shows a freshly checked reconnect action with no stale title, unsafe link, or hidden accessible label", () => {
  const out = markup(item);
  expect(out).toContain("Reconnect Accounts mail");
  expect(out).toContain("Supplier review");
  expect(out).not.toMatch(/SECRET_CANARY|PRIVATE_BODY|href=/);
  for (const blocked of [markup(null), markup(item, true)]) {
    expect(blocked).toContain(BACKGROUND_ATTENTION);
    expect(blocked).not.toMatch(/Supplier|Accounts|href=|SECRET_CANARY|PRIVATE_BODY/);
  }
  expect(
    markup({ ...item, work: "account@private.example", integration: "https://private.example/path" }),
  ).not.toContain("private.example");
});
it("never copies a stale recovery preview into a toast or a notification link", () => {
  const step = noticeToastPlan({
    notices: [{ notice, at: 123 }],
    now: 123,
    windowMode: false,
    pathname: "/agent",
  });
  expect(step).toMatchObject({ kind: "single", title: BACKGROUND_ATTENTION, href: "/agent/notices" });
  expect(JSON.stringify(step)).not.toMatch(/SECRET|PRIVATE_BODY|Supplier|Accounts/);
});
