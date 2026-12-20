import type { TransferChoices } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { agentChatMenuItems } from "@/components/agent/agent-chat-menu";
import { emptyDraft, selectExcerpt } from "@/lib/transfer-queries";
import { TransferEditor } from "./transfer-dialog";

const id = "63937ecb-616a-4994-b86b-644d98c663cd";
const choices: TransferChoices = {
  people: [{ id, name: "Thomas" }],
  agents: [],
  references: [],
  excerpts: [{ id, revision: "1".repeat(64), text: "Selected prose." }],
};
it("starts with a blank draft and no selected destination, never flattening the transcript", () => {
  const draft = emptyDraft();
  expect(draft).toEqual({ text: "", recipient: "", excerpts: [], references: [] });
  const render = (kind: "invite" | "handoff") =>
    renderToStaticMarkup(
      <TransferEditor
        mode={kind}
        draft={draft}
        choices={choices}
        busy={false}
        update={() => {}}
        review={() => {}}
      />,
    );
  const html = render("invite");
  expect(html).toContain("Choose visible excerpts");
  expect(html).toContain("Thomas");
  expect(html).toContain("Review invitation");
  expect(html).toContain("4,000 characters remaining");
  expect(html).not.toMatch(/<option[^>]*selected[^>]*>Thomas/);
  expect(html).toMatch(/<textarea[^>]*><\/textarea>/);
  expect(render("handoff")).toContain("No team bot is available for this hand-off.");
  const item = choices.excerpts[0];
  if (!item) throw new Error("Missing excerpt");
  const selected = selectExcerpt(draft, item, true);
  expect(selected).toMatchObject({ text: item.text, excerpts: [{ id, revision: item.revision }] });
  expect(selectExcerpt(selected, item, true)).toEqual(selected);
  expect(selectExcerpt(selected, item, false)).toEqual(draft);
});
it("shows the whole server distinction for a selected name even below a clipped native option", () => {
  const peer = { id, name: "Morgan", detail: "Developer · joined 2026-11-10 12:00 UTC" };
  const other = {
    ...peer,
    id: "079fa593-66c4-4cfb-8352-ac4db08be105",
    detail: "Team Lead · joined 2026-11-11 12:00 UTC",
  };
  const rendered = renderToStaticMarkup(
    <TransferEditor
      mode="invite"
      choices={{ ...choices, people: [peer, other] }}
      draft={{ ...emptyDraft(), recipient: id }}
      busy={false}
      update={() => {}}
      review={() => {}}
    />,
  );
  expect(rendered.split(peer.detail)).toHaveLength(3);
  expect(rendered.split(other.detail)).toHaveLength(2);
  expect(rendered).toMatch(/<bdi[^>]*>Morgan · Developer/);
});
it("offers two distinct actions only when the chat's menu has an authorized handler", () => {
  const action = vi.fn();
  const common = {
    togglePin: action,
    rename: action,
    emoji: action,
    toggleUnread: action,
    toggleArchive: action,
  };
  const chat = { pinnedAt: null, unread: false, archived: false };
  const ordinary = agentChatMenuItems(chat, common);
  expect(ordinary.some((i) => i.id === "invite" || i.id === "handoff")).toBe(false);
  const rows = agentChatMenuItems(chat, { ...common, transfer: action }).filter(
    (i) => i.id === "invite" || i.id === "handoff",
  );
  expect(rows.map((i) => i.label)).toEqual(["Invite a colleague", "Hand off to a team bot"]);
  for (const item of rows) item.onSelect();
  expect(action.mock.calls).toEqual([["invite"], ["handoff"]]);
});
