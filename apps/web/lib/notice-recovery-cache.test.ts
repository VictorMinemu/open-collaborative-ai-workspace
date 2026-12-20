import { randomUUID } from "node:crypto";
import type { MeResponse, Notice } from "@ocw/contracts";
import { QueryClient } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { noticeKeys, noticeViewer, redactRecovery } from "./notice-queries";

const id = randomUUID(),
  agentId = randomUUID(),
  automationId = randomUUID();
const me = { user: { id: randomUUID() }, organization: { id: randomUUID() } } as MeResponse;
it("partitions by workspace and viewer and purges stale sensitive copies across every tab", () => {
  const viewer = noticeViewer(me),
    another = noticeViewer({ ...me, organization: { ...me.organization, id: randomUUID() } });
  expect(viewer).not.toEqual(another);
  expect(viewer).not.toBe(noticeViewer({ ...me, user: { ...me.user, id: randomUUID() } }));
  const qc = new QueryClient(),
    target = { kind: "automation" as const, automationId };
  const notice: Notice = {
    id,
    agentId,
    kind: "automation.paused",
    source: "automation",
    title: "SECRET_CANARY",
    body: "SECRET_CANARY",
    link: target,
    state: "open",
    silent: false,
    snoozedUntil: null,
    createdAt: new Date().toISOString(),
    doneAt: null,
    seenAt: null,
    recovery: {
      cause: "model_not_allowed",
      work: "SECRET_CANARY",
      integration: null,
      target,
      action: { kind: "choose_model" },
    },
  };
  const data = {
    pages: [
      {
        items: [notice, { ...notice, id: randomUUID(), kind: "digest.daily", recovery: undefined }],
        nextCursor: null,
      },
    ],
    pageParams: [null],
  };
  for (const tab of ["open", "done"] as const) qc.setQueryData(noticeKeys.tab(tab, viewer), data);
  qc.setQueryData(noticeKeys.tab("open", another), data);
  redactRecovery(qc, id, viewer);
  for (const tab of ["open", "done"] as const)
    expect(JSON.stringify(qc.getQueryData(noticeKeys.tab(tab, viewer)))).not.toMatch(
      /SECRET_CANARY|automationId/,
    );
  expect(JSON.stringify(qc.getQueryData(noticeKeys.tab("open", another)))).toContain("SECRET_CANARY");
});
