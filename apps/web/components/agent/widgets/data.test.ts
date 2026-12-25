import type { CoordinationCase } from "@ocw/contracts";
import { expect, it } from "vitest";
import { projectRequests, requestData } from "./data";

const now = Date.parse("2026-10-14T12:00:00Z");
const people = [{ userId: "p", displayName: "Alex Rivera" }];
const work = { source: "requests", person: "Alex", days: 7, views: ["summary", "status", "trend"] } as const;
const item: CoordinationCase = {
  id: "a",
  senderId: "me",
  recipientId: "p",
  kind: "request",
  state: "verified",
  createdAt: new Date(now).toISOString(),
  updatedAt: new Date(now).toISOString(),
  subject: "private",
  version: 1,
  events: [],
  dueAt: null,
};
const data = (items: CoordinationCase[], list = people, prompt = "¿Cómo va Álex?") =>
  requestData({ ...work, views: [...work.views] }, prompt, "me", list, items, now, true);
it("binds an unambiguous name to the question, never to a model-supplied account", () => {
  expect(data([item], people, "Cómo va Alexander")).toBeNull();
  expect(data([item], [...people, { userId: "q", displayName: "Alex Cruz" }])).toBeNull();
  expect(data([item], [])).toBeNull();
});
it("counts only requests sent by the viewer to this person in the selected window", () => {
  const result = data([
    item,
    item,
    { ...item, id: "b", state: "submitted" },
    { ...item, id: "c", senderId: "third" },
    { ...item, id: "d", recipientId: "me", senderId: "p" },
    { ...item, id: "e", kind: "notice" },
    { ...item, id: "f", createdAt: "2026-09-01T00:00:00Z" },
  ]);
  expect(result?.count).toBe(2);
  expect(result?.summary.map((r) => r.value)).toEqual([2, 1, 1]);
  expect(result?.trend.map((r) => r.value)).toEqual([0, 0, 0, 0, 0, 0, 2]);
  expect(result?.status).toHaveLength(2);
  expect(JSON.stringify(result)).not.toContain("private");
});
it("handles empty data, newer revisions and all-time totals separately from trends", () => {
  expect(data([])?.count).toBe(0);
  const result = requestData(
    { source: "requests", views: ["summary"] },
    "stats",
    "me",
    [],
    [
      item,
      { ...item, version: 2, state: "declined" },
      { ...item, id: "z", senderId: "p", recipientId: "me", state: "requested" },
    ],
    now,
    false,
  );
  expect(result?.count).toBe(2);
  expect(result?.summary.map((r) => r.value)).toEqual([2, 1, 0]);
});
it("schedules only visible requests using the last approved date, never pending proposals", () => {
  const items = [
    {
      ...item,
      state: "accepted" as const,
      events: [
        {
          action: "approve" as const,
          at: item.updatedAt,
          actorId: "me",
          note: "",
          agreedDueAt: "2026-10-22T12:00:00Z",
        },
        {
          action: "reschedule" as const,
          at: item.updatedAt,
          actorId: "p",
          note: "",
          proposedDueAt: "2026-10-29T12:00:00Z",
        },
      ],
    },
    { ...item, id: "other", recipientId: "x" },
  ];
  const project = projectRequests(
    { ...work, views: [...work.views] },
    "Alex",
    "me",
    people,
    items,
    now,
    true,
    "open",
  );
  expect(project?.schedule).toEqual([
    {
      id: "a",
      label: "private",
      person: "Alex Rivera",
      state: "Aceptado",
      start: now,
      due: Date.parse("2026-10-22T12:00:00Z"),
    },
  ]);
  expect(project?.people).toEqual([{ label: "Alex Rivera", value: 1 }]);
});
