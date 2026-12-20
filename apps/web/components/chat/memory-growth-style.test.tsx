import type { AgentCardProfileView } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ProfileCardView } from "./profile-card";

const noop = () => {};
it("identifies the author's sent words only on the private review and offers Save, Edit and Dismiss", () => {
  const view: AgentCardProfileView = {
    sections: { howToTalkToYou: "Use clear examples." },
    agentName: null,
    state: "pending",
    tainted: false,
    baseVersion: 1,
    expiresAt: "2026-12-29T00:00:00.000Z",
  };
  const show = (v: AgentCardProfileView) =>
    renderToStaticMarkup(
      <ProfileCardView
        view={v}
        agentName="Nova"
        ownerName="Ana"
        isOwner
        busy={null}
        already={false}
        renameChecked={false}
        openHref={null}
        now={Date.parse("2026-12-12T04:00:00.000Z")}
        onSave={noop}
        onEdit={noop}
        onNotNow={noop}
        onRename={noop}
      />,
    );
  expect(show(view)).not.toContain("From your own sent messages");
  const html = show({ ...view, origin: "memory_review" });
  for (const sentence of [
    "From your own sent messages",
    "How to talk to you",
    "Use clear examples.",
    "Save",
    "Edit",
    "Dismiss",
  ])
    expect(html).toContain(sentence);
});
