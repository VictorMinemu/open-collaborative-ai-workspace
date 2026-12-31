import type { WorkSession } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { EventStream, HistoryBar } from "./event-stream";
import { AttentionStatus, sessionAttention } from "./session-attention";
import { type SessionHeaderProps, SessionMenuBody } from "./session-menu";
import { sessionPeople } from "./session-people";
import { TerminalsContext, type TerminalsValue } from "./terminal/terminals-context";
import { WideSessionHeader } from "./wide-session-header";

/**
 * The one-line session header: what the line keeps, that the rest is still reachable behind ⋯, what it says about a
 * session that needs somebody, and that nothing of it is ever drawn over the conversation.
 */

const TITLE = "Sign in to Work Zone from the desktop app and keep the session after a restart";
const session = {
  id: "session",
  title: TITLE,
  status: "idle",
  deviceOnline: true,
  runtime: "claude-code",
  createdBy: "owner",
  createdByName: "Ana Ruiz",
  settings: { effective: null, requested: {}, pending: false },
  browser: { status: "available", live: true },
} as unknown as WorkSession;

const people = sessionPeople({
  session,
  prompts: [],
  me: "me",
  members: [{ userId: "sam", displayName: "Sam Viewer", avatarUrl: null }],
  present: [{ userId: "sam", state: "online" }],
  availability: "ready",
  locale: "en",
});

const props = (over: Partial<SessionHeaderProps> = {}): SessionHeaderProps => ({
  session,
  title: TITLE,
  details: <p>The details</p>,
  people,
  follow: { following: false, busy: false, conflict: false, toggle: vi.fn() } as SessionHeaderProps["follow"],
  usage: undefined,
  panel: null,
  onPanel: vi.fn(),
  queued: 2,
  changesCount: 3,
  showChanges: true,
  hasTimeline: true,
  mode: "normal",
  onModeChange: vi.fn(),
  menu: { ask: true, rename: true, assign: { kind: "item" }, settle: "settle", archive: true },
  onAction: vi.fn(),
  ...over,
});

const line = (over: Partial<SessionHeaderProps> = {}) =>
  renderToStaticMarkup(
    <WideSessionHeader
      {...props(over)}
      back={{ label: "Back to #eng", href: "/chat/eng" }}
      place={<span>customer-portal</span>}
      status={<AttentionStatus attention="approval" session={{ ...session, status: "waiting_approval" }} />}
      share={<button type="button">Share</button>}
    />,
  );
const body = (over: Partial<SessionHeaderProps> = {}) =>
  renderToStaticMarkup(<SessionMenuBody {...props(over)} show={vi.fn()} act={vi.fn()} leave={vi.fn()} />);

describe("the session header's one line", () => {
  it("is a single row of a fixed height that never wraps", () => {
    const html = line();
    expect(html).toMatch(/^<header [^>]*data-testid="session-header"[^>]*><div class="flex h-12 /u);
    // The header has that one row and nothing after it.
    expect(html.endsWith("</div></header>")).toBe(true);
    expect(html).not.toContain("flex-wrap");
  });

  it("keeps the way back, the project, the whole title, the state, Share, the changes and the menu", () => {
    const html = line();
    expect(html).toContain('aria-label="Back to #eng"');
    expect(html).toContain("customer-portal");
    expect(html).toContain(`title="${TITLE}"`);
    expect(html).toContain("Needs approval");
    expect(html).toContain("Share");
    expect(html).toContain('aria-label="Changes, 3 files"');
    expect(html).toContain('aria-label="Session actions"');
    expect(html).toContain('data-user-id="sam"');
  });

  it("leaves out what the menu has: views, activity, queue, context, people, follow and the actions", () => {
    const html = line();
    for (const word of [
      "Verbose",
      "Activity",
      "Queue",
      "Context",
      ">People",
      "Follow",
      "Rename",
      "The details",
    ])
      expect(html).not.toContain(word);
  });

  it("shows no changes without the right to see them, nor when there are none", () => {
    expect(line({ showChanges: false })).not.toContain("bar-changes");
    expect(line({ changesCount: 0 })).not.toContain("bar-changes");
  });
});

describe("the menu behind ⋯", () => {
  it("offers a terminal in the session's folder to the computer's owner only (ADR-0203)", () => {
    const at = { ...session, deviceId: "mac", projectId: "repo" } as WorkSession;
    const menuOn = (devices: TerminalsValue["devices"]) =>
      renderToStaticMarkup(
        <TerminalsContext.Provider value={{ ready: true, terminals: [], projects: [], devices } as never}>
          <SessionMenuBody {...props({ session: at })} show={vi.fn()} act={vi.fn()} leave={vi.fn()} />
        </TerminalsContext.Provider>,
      );
    expect(menuOn([{ deviceId: "mac", refusal: null }])).toContain('data-testid="new-terminal"');
    expect(menuOn([])).not.toContain("New terminal");
  });

  it("has every tool, fact and action the line leaves out", () => {
    const html = body();
    expect(html).toContain("The details");
    for (const id of [
      "open-queue",
      "open-changes",
      "open-activity",
      "open-browser",
      "session-people-button",
      "session-usage",
      "session-rename",
      "session-ask-my-agent",
      "session-assign",
      "session-settle",
      "session-archive",
    ])
      expect(html, id).toContain(`data-testid="${id}"`);
    for (const view of ["Normal", "Verbose", "Summary"]) expect(html).toContain(view);
    expect(html).toContain('aria-label="Follow"');
    expect(html).toContain("1 here");
  });

  it("offers only what this viewer and this session allow", () => {
    const html = body({
      showChanges: false,
      hasTimeline: false,
      session: { ...session, browser: { status: "off_policy", live: false } } as WorkSession,
      menu: { rename: false, assign: { kind: "none" }, settle: null, archive: false },
      people: { ...people, availability: "checking" },
    });
    for (const id of ["open-changes", "open-activity", "open-browser", "session-rename", "session-archive"])
      expect(html, id).not.toContain(`data-testid="${id}"`);
    expect(html).not.toContain("Verbose");
    expect(html).not.toContain("Follow");
  });

  it("every row is a 44 px target below 1024 px", () => {
    const buttons = body().match(/<button [^>]*>/gu) ?? [];
    expect(buttons.length).toBeGreaterThan(10);
    for (const button of buttons) expect(button).toMatch(/min-h-(?:11|\[44px\])/u);
  });
});

describe("what the line says about the session's state", () => {
  const at = (over: Partial<WorkSession>, seen = { asked: false, folderInUse: false }) =>
    sessionAttention({ ...session, ...over }, seen);

  it("names what needs somebody and stays quiet while the session works or is ready", () => {
    expect(at({})).toBeNull();
    expect(at({ status: "running" })).toBeNull();
    expect(at({ status: "provisioning" })).toBeNull();
    expect(at({ status: "failed" })).toBe("failed");
    expect(at({ status: "waiting_approval" })).toBe("approval");
    expect(at({ status: "running" }, { asked: true, folderInUse: false })).toBe("approval");
    expect(at({ status: "provisioning" }, { asked: false, folderInUse: true })).toBe("folder");
    expect(at({ status: "host_offline", deviceOnline: false })).toBe("offline");
    expect(at({ status: "idle", deviceOnline: false })).toBe("offline");
    expect(at({ waiting: { reason: "usage", until: null } } as Partial<WorkSession>)).toBe("paused");
    expect(at({ status: "archived", deviceOnline: false })).toBe("archived");
    expect(at({ status: "completed" })).toBe("ended");
  });

  it("does not call a session offline while it comes back to its connected computer (ADR-0210)", () => {
    const parked = { status: "provisioning", offlineSince: "2026-12-31T11:00:00.000Z" } as const;
    const resuming = { state: "continuing", until: null, detail: null, promptId: null } as const;
    expect(at({ ...parked, resuming })).toBeNull();
    expect(at({ ...parked, resuming: null })).toBe("offline");
    expect(at({ ...parked, resuming, deviceOnline: false })).toBe("offline");
  });

  it("says it in words, as a status, in the pill and in the phone's line", () => {
    const words = {
      failed: "Failed",
      approval: "Needs approval",
      folder: "Folder in use",
      offline: "Host offline",
      paused: "Paused",
    } as const;
    for (const plain of [false, true])
      for (const [attention, word] of Object.entries(words)) {
        const html = renderToStaticMarkup(
          <AttentionStatus attention={attention as keyof typeof words} session={session} plain={plain} />,
        );
        expect(html).toContain('role="status"');
        expect(html).toContain('data-testid="session-status"');
        expect(html).toContain(word);
      }
  });
});

describe("nothing over the conversation", () => {
  const history = {
    viewer: null,
    pending: false,
    error: false,
    data: undefined as undefined,
    load: () => undefined,
    close: () => undefined,
  };
  const stream = (h: Parameters<typeof HistoryBar>[0]["history"]) =>
    renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <EventStream
          history={h}
          mode="verbose"
          session={session}
          state={{
            session,
            prompts: [],
            approvals: [],
            events: [],
            streaming: {},
            changes: null,
            lastSeq: 0,
          }}
        />
      </QueryClientProvider>,
    );

  it("the transcript carries no view switch, no Activity and nothing that sticks while it scrolls", () => {
    for (const html of [stream(history), stream({ ...history, pending: true })]) {
      expect(html).toContain('data-testid="event-stream"');
      expect(html).not.toMatch(/\b(?:sticky|fixed|absolute)\b/u);
      expect(html).not.toContain('type="radio"');
      expect(html).not.toContain("Activity");
    }
  });

  it("an older part of the session says so in a line of its own, only while it is open", () => {
    expect(renderToStaticMarkup(<HistoryBar history={history} />)).toBe("");
    const html = renderToStaticMarkup(<HistoryBar history={{ ...history, pending: true }} />);
    expect(html).toContain("Session history");
    expect(html).toContain("Back to latest");
    expect(html).not.toContain("sticky");
  });
});
