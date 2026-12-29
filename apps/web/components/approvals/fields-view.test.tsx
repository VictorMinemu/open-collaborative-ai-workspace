import type { ApprovalDetail } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FieldsView } from "./fields-view";
import { SESSION_CHANGE, sessionChangeFailed } from "./session-change";

/**
 * 07.42-13 (ADR-0117 §4): the review of a kind without a screen of its own. Where the server says which fields will be
 * sent, they are apart from what the workspace itself says; every other kind reads as before.
 */
type View = Extract<ApprovalDetail["view"], { type: "fields" }>;
const none = { hiddenCharacters: false, maskedSecret: false };
const ours = [
  { label: "Service", value: "Zendesk" },
  { label: "Account", value: "soporte@" },
  { label: "Effect", value: "Changes data" },
];
const args = ["Asked by", "Prompt by", "Account", "Effect"].map((label) => ({
  label,
  value: `their ${label}`,
}));
const markup = (view: Partial<View>) =>
  renderToStaticMarkup(<FieldsView view={{ type: "fields", title: "x", fields: ours, ...view }} />);
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();
const sent = (over: Partial<NonNullable<View["sent"]>> = {}): Partial<View> => ({
  fields: [...ours, ...args],
  sent: { from: 3, cut: false, notices: none, json: '{"asked_by":"them"}', ...over },
});

describe("the generic review", () => {
  it("shows any other kind's fields in one list, and nothing for a kind without them", () => {
    expect(text(markup({}))).toBe("Service Zendesk Account soporte@ Effect Changes data");
    expect(markup({ fields: [] })).toBe("");
  });

  it("puts what will be sent under its own heading, whatever its fields are called", () => {
    const html = markup(sent());
    const [before = "", after = ""] = html.split('data-testid="approval-sent"');
    expect(text(before)).toContain("Effect Changes data");
    expect(before).not.toContain("their ");
    expect(text(after)).toContain("What will be sent");
    for (const { label, value } of args) expect(text(after)).toContain(`${label} ${value}`);
    expect(html).toMatch(/<section aria-labelledby="([^"]+)"[^>]*data-testid="approval-sent"[\s\S]*id="\1"/);
  });

  it("shows the whole request when something was shortened, and says what else is not as it is", () => {
    expect(markup(sent())).not.toContain('data-testid="arguments-json"');
    expect(markup(sent())).not.toContain('data-testid="request-notices"');
    const [, json = ""] =
      /<pre[^>]*data-testid="arguments-json"[^>]*>([\s\S]*?)<\/pre>/.exec(markup(sent({ cut: true }))) ?? [];
    expect(text(json).replaceAll(" ", "")).toBe('{"asked_by":"them"}');
    const words = text(markup(sent({ notices: { hiddenCharacters: true, maskedSecret: true } })));
    expect(words).toContain("Contains hidden characters, shown as ⟨U+…⟩.");
    expect(words).toContain("A value looks like a secret and is masked.");
  });

  it("has no such part when nothing will be sent", () => {
    expect(markup({ sent: { from: 3, cut: false, notices: none, json: "{}" } })).not.toContain(
      "approval-sent",
    );
  });
});

it("shows the entire schedule revision as inert text including the last line", () => {
  const html = markup({
    automationText: {
      action: "update",
      current: "Old instructions",
      proposed: "x".repeat(3800) + "\n<img src=x> Check evidence",
    },
  });
  expect(text(html)).toContain("Current text Old instructions Proposed text");
  expect(html).toContain("&lt;img src=x&gt; Check evidence");
  expect(html).not.toContain("<img");
});

/** ADR-0160: the assistant carries the person's answer to a session, so they read exactly what it asks for. */
it("a session's request is shown whole under what it is, with the answer it would get", () => {
  const html = markup({
    fields: [
      { label: "Project", value: "billing-api · MacBook Pro" },
      { label: "Answer", value: "Allow this one time" },
    ],
    sessionChange: {
      action: "answer_approval",
      current: "$ git push --force origin main",
    },
  });
  expect(text(html)).toContain("Answer Allow this one time");
  expect(text(html)).toContain("The session asks $ git push --force origin main");
  expect(SESSION_CHANGE.answer_approval).toEqual({
    approve: "Confirm",
    applied: "Answer sent to the session",
  });
  expect(sessionChangeFailed("approval_closed")).toBe("The session no longer waits for that answer.");
});
