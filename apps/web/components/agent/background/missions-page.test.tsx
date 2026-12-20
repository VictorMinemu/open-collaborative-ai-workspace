import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { missionThreadHref } from "@/lib/mission-queries";
import { MissionRows } from "./missions-page";
import { missionFixture } from "./test-mission";

it("preserves the reviewed thread and the task card as separate links", () => {
  const view = missionFixture(true);
  expect(missionThreadHref(view)).toBe(
    `/chat/${view.conversationId}?thread=${view.rootMessageId}&m=${view.taskMessageId}`,
  );
  expect(renderToStaticMarkup(<MissionRows items={[view]} />)).toContain(
    `/agent/${view.agentId}/missions/${view.id}`,
  );
  const draft = missionFixture();
  expect(missionThreadHref(draft)).toBe(`/chat/${draft.conversationId}?m=${draft.rootMessageId}`);
  expect(missionThreadHref({ ...draft, rootMessageId: null, conversationKind: "dm" })).toBe(
    `/chat/dm/${draft.conversationId}`,
  );
});
