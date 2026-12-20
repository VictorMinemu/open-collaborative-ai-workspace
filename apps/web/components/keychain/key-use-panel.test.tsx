import { randomUUID } from "node:crypto";
import type { KeyUseRequest } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { keyUseKeys, submitUse } from "@/lib/key-use-queries";
import { UseChoices, UseSummary } from "./key-use-panel";

const id = randomUUID(),
  expiresAt = new Date(Date.now() + 3600000).toISOString();
const row: KeyUseRequest = {
  id,
  status: "pending",
  createdAt: new Date().toISOString(),
  expiresAt,
  item: { id: randomUUID(), name: "My example", revision: 1 },
  agent: { id: randomUUID(), name: "Aware" },
  helper: { id: randomUUID(), name: "Helper" },
  destination: { origin: "https://example.test", operation: "GET" },
  task: { id: randomUUID(), expiresAt },
  tainted: true,
  actionHash: "a".repeat(64),
  reusableScopes: ["hour", "always", "task"],
};
afterEach(() => vi.unstubAllGlobals());
it("shows the owner, helper, destination, deadline and separate permission", () => {
  const html = renderToStaticMarkup(
    <>
      <UseSummary row={row} />
      <UseChoices row={row} scope="once" onSelect={() => {}} />
    </>,
  );
  for (const visible of [
    "Helper",
    "Aware",
    "https://example.test",
    "GET",
    "My example",
    "outside content",
    "Once",
    "One hour",
    "Until revoked",
    "This task",
    "does not approve",
  ])
    expect(html).toContain(visible);
  expect(html.match(/checked=""/g)).toHaveLength(1);
  expect(html).not.toContain(row.actionHash);
});
it("offers only once without any permission and omits closed tasks", () => {
  const render = (r: KeyUseRequest) =>
    renderToStaticMarkup(<UseChoices row={r} scope="once" onSelect={() => {}} />);
  expect(render({ ...row, task: null })).not.toContain("This task");
  expect(render({ ...row, reusableScopes: [] })).not.toMatch(/This task|One hour|Until revoked/);
  expect(keyUseKeys("tenant", "person", "session")).not.toEqual(keyUseKeys("other", "person", "session"));
  expect(keyUseKeys("tenant", "person", "session")).not.toEqual(keyUseKeys("tenant", "person", "next"));
});
it("never retries a stale decision and refreshes after conflict", async () => {
  const send = vi.fn().mockResolvedValue(new Response(null, { status: 409 })),
    refresh = vi.fn();
  vi.stubGlobal("fetch", send);
  await expect(
    submitUse(id, { decision: "decline", actionHash: row.actionHash }, refresh),
  ).rejects.toMatchObject({ status: 409 });
  expect(send).toHaveBeenCalledOnce();
  expect(refresh).toHaveBeenCalledOnce();
});
