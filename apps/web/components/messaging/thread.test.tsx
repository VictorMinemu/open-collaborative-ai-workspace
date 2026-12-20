import { renderToStaticMarkup as render } from "react-dom/server";
import { expect, it } from "vitest";
import { first, thread } from "./fixtures";
import { composerKey, Delivery, MessageText, ThreadState } from "./thread";

it("treats content as inert text and wipes the draft whenever assignment changes", () => {
  const html = render(<MessageText text="<img src='https://example.test/'> **Hi**" />);
  expect(html).toContain("&lt;img");
  expect(html).not.toMatch(/<img|<a |<strong/);
  expect(composerKey(thread)).not.toBe(composerKey({ ...thread, revision: 99 }));
  expect(composerKey(thread)).not.toBe(composerKey({ ...thread, id: thread.linkId }));
});
it("labels only proven delivery and never offers a retry after uncertainty", () => {
  const html = render(
    <Delivery
      message={{
        id: first,
        direction: "human",
        text: "not rendered",
        createdAt: thread.updatedAt,
        expiresAt: thread.updatedAt,
        delivery: "unknown",
        deliveryId: first,
        acknowledged: false,
      }}
    />,
  );
  expect(html).toContain("Outcome unknown");
  expect(html).not.toMatch(/Delivered|Retry|not rendered/);
  const opted = render(<ThreadState thread={{ ...thread, suppressed: true }} />);
  expect(opted).toContain("Only this contact can opt back in by sending ALTA.");
});
it("never keeps an expired message from an older page or duplicates it across the refreshed slice", async () => {
  const { retainedMessages } = await import("./thread");
  const m = {
    id: first,
    createdAt: thread.updatedAt,
    expiresAt: "2026-12-14T09:00:00.000Z",
    direction: "in" as const,
    text: "Inert",
    delivery: null,
    acknowledged: false,
    deliveryId: null,
  };
  const another = { ...m, id: thread.linkId, expiresAt: "2026-12-14T09:05:00.000Z" };
  expect(retainedMessages([m, another], [another], Date.parse("2026-12-14T08:59:59Z"))).toEqual([m, another]);
  expect(retainedMessages([m, another], [another], Date.parse(m.expiresAt))).toEqual([another]);
  expect(retainedMessages([m, another], [another], Date.parse(another.expiresAt))).toEqual([]);
});
it("shows a separate accessible opt-out notice without any delivery or assignment actions", () => {
  const html = render(<ThreadState thread={{ ...thread, suppressed: true }} />);
  expect(html).toContain('role="status"');
  expect(html).toContain("Opted out");
  expect(html).not.toContain("<button");
});
