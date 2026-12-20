import type { WorkPrompt, WorkSession } from "@ocw/contracts";
import { aggregatePresence } from "@ocw/realtime-client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { PanelTabs, restoreSessionPanel } from "./session-panels";
import { SessionPeople, SessionPeopleButton, sessionPeople } from "./session-people";

const session = {
  id: "session",
  createdBy: "owner",
  createdByName: "Alex Owner",
  teamProjectHidden: true,
  projectName: "Hidden folder",
} as WorkSession;
const prompt = (over: Partial<WorkPrompt> = {}) =>
  ({ authorUserId: "writer", authorName: "Olive Writer", ...over }) as WorkPrompt;
const source = {
  session,
  prompts: [prompt(), prompt()],
  me: "self",
  members: [
    { userId: "self", displayName: "Sam Viewer", avatarUrl: null },
    { userId: "diff", displayName: "Rue Review", avatarUrl: null },
    { userId: "unrelated", displayName: "Unrelated directory entry", avatarUrl: null },
  ],
  present: aggregatePresence({
    tab1: { userId: "diff", state: "online", activity: "typing" },
    tab2: { userId: "diff", state: "online", activity: "viewing_diff" },
    tab3: { userId: "diff", state: "away" },
    viewer: { userId: "self", state: "online" },
    active: { userId: "owner", state: "online", activity: "controlling" },
    unknown: { userId: "unknown", state: "online", activity: "following" },
    away: { userId: "idle", state: "away" },
    typing: { userId: "writer", state: "online", activity: "typing" },
  }),
  availability: "ready" as const,
  locale: "en",
};
const follow = { following: false, busy: false, conflict: false, toggle: vi.fn() };
const render = (people = sessionPeople(source), settings = follow) =>
  renderToStaticMarkup(<SessionPeople people={people} follow={settings} />);

describe("current session People", () => {
  it("projects the five server labels once per member in a shared roster and excludes self from the stack", () => {
    const people = sessionPeople(source);
    expect(people.viewers.map((p) => p.label)).toEqual([
      "Controlling",
      "Viewing diff",
      "Typing",
      "Following",
      "Away",
    ]);
    const html = render(people);
    for (const person of people.viewers) expect(html).toContain(person.label);
    expect(html.match(/Rue Review/g)).toHaveLength(1);
    expect(html).toContain("Sam Viewer");
    expect(html).toContain("You");
    expect(html).toContain("Someone");
    expect(html).not.toContain("Hidden folder");
    expect(html).not.toContain("Unrelated directory entry");
    const header = renderToStaticMarkup(
      <SessionPeopleButton people={people} wide open={false} onOpen={() => undefined} />,
    );
    expect(header.match(/data-testid="presence-avatar"/g)).toHaveLength(4);
    expect(header).not.toContain('data-user-id="self"');
    expect(header).toContain('aria-label="People, 5 watching, 1 more"');
    expect(header).toContain('aria-expanded="false"');
  });

  it("never infers current activity from old authors, a sponsor, an agent or a Follow setting", () => {
    const bot = { agentId: "agent", displayName: "Scout", handle: "scout" };
    const people = sessionPeople({
      ...source,
      session: { ...session, startedByAgent: bot },
      present: [],
      prompts: [prompt(), prompt({ authorAgent: bot, authorUserId: "owner" })],
    });
    expect(people.viewers).toEqual([]);
    const html = render(people, { ...follow, following: true });
    expect(html.match(/Scout/g)).toHaveLength(1);
    expect(html).toContain("Agent");
    expect(html).toContain("Olive Writer");
    expect(html).toContain("Not here");
    for (const label of ["Controlling", "Viewing diff", "Typing", "Following", "Away"])
      expect(html).not.toContain(label);
    expect(html).toContain("Unfollow");
  });

  it("shows pending or refused follow without enabling any other operation", () => {
    const html = render(sessionPeople(source), { ...follow, busy: true, conflict: true });
    expect(html).toContain('disabled=""');
    expect(html).toContain("Check the follow setting");
    expect(html.match(/<button /g)).toHaveLength(1);
    expect(html).not.toContain("Share");
    expect(html).not.toContain("Assign to me");
  });

  it("drops every previous label, name and action while rechecking access or reconnecting", () => {
    for (const availability of ["checking", "offline"] as const) {
      const people = sessionPeople({ ...source, availability });
      const html = render(people);
      expect(people.viewers).toEqual([]);
      expect(html).not.toContain("Olive Writer");
      expect(html).not.toContain("Rue Review");
      expect(html).not.toContain("Alex Owner");
      expect(html).not.toContain("<button");
      expect(html).toContain(availability === "offline" ? "Reconnecting" : "Checking access");
    }
    const rejoined = sessionPeople({ ...source, present: [{ userId: "self", state: "online" }] });
    expect(rejoined.viewers).toHaveLength(0);
    expect(render(rejoined)).toContain("No one else is here");
  });
});

it("opens one People panel with its own focus target, without adding a tab or restoring a preference", () => {
  const html = renderToStaticMarkup(
    <PanelTabs
      tab="people"
      onTab={vi.fn()}
      queued={2}
      changesCount={3}
      browser={{ status: "available", live: false }}
      hasTimeline
      onClose={vi.fn()}
    >
      Current session participants
    </PanelTabs>,
  );
  expect(html).toContain("Current session participants");
  expect(html).toContain('data-testid="people-heading"');
  expect(html).toContain('aria-label="Close panel"');
  expect(html).not.toContain("tab-browser");
  expect(restoreSessionPanel("people", ["people", "queue"])).toBeNull();
});
