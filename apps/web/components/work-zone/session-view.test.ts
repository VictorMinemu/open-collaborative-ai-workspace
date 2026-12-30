import { CHECKOUT_BUSY_MESSAGE, type WorkSession } from "@ocw/contracts";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { PresenceStack, workPresenceLabel } from "@/components/presence/presence-stack";
import { queryKeys } from "@/lib/queries";
import { changeWorkSessionFollow, workSignal } from "@/lib/use-work-live";
import { currentCheckoutViewer, wzKeys } from "@/lib/workzone-queries";
import { composerRetention } from "./composer";
import {
  accessLostCopy,
  canAnswerApproval,
  isCheckoutSession,
  leftProjectLine,
  PanelTabs,
  panelTabsOf,
  queueWithRights,
  restoreSessionPanel,
  SessionAccountChip,
  SessionBackLink,
  SessionContext,
  sessionAccountLabel,
  sessionAccountTooltip,
  sessionBackLink,
  sessionErrorText,
  sessionProject,
} from "./session-view";

it("explains a failed Codex start without inviting a duplicate prompt", () => {
  const reason = "The Codex sandbox is unavailable on this device.";
  expect(sessionErrorText(reason, 1)).toContain("still queued");
  expect(sessionErrorText(reason, 0)).not.toContain("queued");
  expect(sessionErrorText(reason, 0)).toContain("ocw-runtime doctor");
  expect(sessionErrorText("Something else", 1)).toBe("Something else");
});

it("never shows the code of a busy folder", () => {
  expect(sessionErrorText("checkout_busy", 2)).toBe(CHECKOUT_BUSY_MESSAGE);
});

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => undefined }) }));

it("keeps unsent text through a confirmed loss of the right to write, and ends only the send in flight", () => {
  const text = "Draft a release note";
  expect(composerRetention(text, false, true, false, false)).toBe("all");
  expect(composerRetention(text, false, false, true, false)).toBe("all");
  expect(composerRetention(text, false, false, false, false)).toBe("text");
  expect(composerRetention(text, false, false, false, true)).toBe("text");
  expect(composerRetention("/model", false, false, false, true)).toBe("all");
  expect(composerRetention("/model", false, false, false, false)).toBe("text");
  expect(composerRetention(text, true, false, true, true)).toBe("nothing");
});

/** The session view's words for a lost session and for a creator who left the project (07.9-10, R7, D-12). */
it("offers a decision only with the current viewer grain and the exact pending request", () => {
  const pending = { workSessionId: "session", status: "pending" as const, canDecide: true };
  expect(canAnswerApproval("session", pending, true)).toBe(true);
  expect(canAnswerApproval("session", pending, false)).toBe(false);
  expect(canAnswerApproval("other", pending, true)).toBe(false);
  expect(canAnswerApproval("session", { ...pending, status: "approved" }, true)).toBe(false);
  expect(canAnswerApproval("session", { ...pending, canDecide: false }, true)).toBe(false);
  expect(canAnswerApproval("session", { workSessionId: "session", status: "pending" }, true)).toBe(false);
});

describe("session view words", () => {
  it("says why the session went away, with today's words for every cause but visibility (R7)", () => {
    expect(accessLostCopy("visibility", "Ana Ruiz")).toEqual({
      title: "You can no longer see this session",
      description: "Who can see it changed. Ask Ana Ruiz if you need it back.",
    });
    expect(accessLostCopy("visibility", null).description).toBe(
      "Who can see it changed. Ask the owner if you need it back.",
    );
    for (const cause of ["role", "device", "module", null]) {
      expect(accessLostCopy(cause, "Ana Ruiz")).toEqual({
        title: "You no longer have access to this session",
        description: "Your role or permissions changed. Ask an admin if you need it back.",
      });
    }
  });

  it("replaces the composer for a creator who left the project (D-12)", () => {
    expect(leftProjectLine("Customer portal")).toBe(
      "You left Customer portal. You can still read and archive this session.",
    );
  });

  it("never uses the words ACL, grant, audience, scope or visibility rule (N4)", () => {
    const words = [
      ...Object.values(accessLostCopy("visibility", "Ana")),
      ...Object.values(accessLostCopy("role", "Ana")),
      leftProjectLine("Customer portal"),
    ].join(" ");
    expect(words).not.toMatch(/\b(acl|grant|grants|audience|scope|visibility rule)\b/i);
  });
});

/** 07.16-18 (D-13, PD-19): "Back to <conversation>" from the server's per-viewer origin, never a client return URL. */
describe("session back link", () => {
  const conv = "11111111-1111-4111-8111-111111111111";
  const root = "22222222-2222-4222-8222-222222222222";
  const card = "33333333-3333-4333-8333-333333333333";

  it("a channel thread: '#name' and the permalink of the card in its thread", () => {
    expect(
      sessionBackLink({
        conversationId: conv,
        kind: "channel",
        name: "eng",
        threadRootId: root,
        messageId: card,
      }),
    ).toEqual({ label: "Back to #eng", href: `/chat/${conv}?thread=${root}&m=${card}` });
  });

  it("a channel message without a thread: the channel permalink", () => {
    expect(
      sessionBackLink({
        conversationId: conv,
        kind: "channel",
        name: "eng",
        threadRootId: null,
        messageId: card,
      }).href,
    ).toBe(`/chat/${conv}?m=${card}`);
  });

  it("a DM or a group: the name as the DM list shows it, the DM permalink", () => {
    for (const kind of ["dm", "group"] as const) {
      expect(
        sessionBackLink({ conversationId: conv, kind, name: "Atlas", threadRootId: root, messageId: card }),
      ).toEqual({ label: "Back to Atlas", href: `/chat/dm/${conv}?m=${card}` });
    }
  });

  it("an AI chat: its title and the AI chat route", () => {
    expect(
      sessionBackLink({
        conversationId: conv,
        kind: "ai_chat",
        name: "Invoice bug",
        threadRootId: null,
        messageId: card,
      }),
    ).toEqual({ label: "Back to Invoice bug", href: `/chat/ai/${conv}` });
  });

  it("SessionBackLink: a link to the built target, 44 px on mobile, truncating its label", () => {
    const html = renderToStaticMarkup(
      createElement(SessionBackLink, {
        origin: { conversationId: conv, kind: "channel", name: "eng", threadRootId: null, messageId: card },
      }),
    );
    expect(html).toContain('data-testid="session-back"');
    expect(html).toContain(`href="/chat/${conv}?m=${card}"`);
    expect(html).toContain("max-md:h-11");
    expect(html).toContain('<span class="truncate">Back to #eng</span>');
  });
});

/** 07.18-12 (D-11): the pool account a session runs on, label only, in the header. */
describe("session account", () => {
  const account = (label: string) => ({
    id: "44444444-4444-4444-8444-444444444444",
    label,
    provider: "claude" as const,
  });
  const base = { deviceName: "build-01", runtime: "claude-code" as const };

  it("names the pool account, the device's own login, or nothing for an older API", () => {
    expect(sessionAccountLabel({ poolAccount: account("ana@acme.dev") })).toBe("Account: ana@acme.dev");
    expect(sessionAccountLabel({ poolAccount: null })).toBe("This device's login");
    expect(sessionAccountLabel({})).toBeNull();
  });

  it("cuts a long label to 32 characters with an ellipsis; the tooltip keeps it whole", () => {
    const long = "a-very-long-pool-account-label-for-the-team@acme.dev";
    const label = sessionAccountLabel({ poolAccount: account(long) });
    expect(label).toBe(`Account: ${long.slice(0, 31)}…`);
    expect(label?.length).toBe("Account: ".length + 32);
    expect(sessionAccountTooltip({ ...base, poolAccount: account(long) })).toBe(
      `Pool account ${long} · on build-01`,
    );
    expect(sessionAccountTooltip({ ...base, poolAccount: null })).toBe(
      "Claude Code uses its own sign-in on build-01",
    );
  });

  it("renders a quiet chip with the label, and nothing without the field", () => {
    const html = renderToStaticMarkup(
      createElement(SessionAccountChip, { session: { ...base, poolAccount: account("A") } }),
    );
    expect(html).toContain('data-testid="session-account"');
    expect(html).toContain("Account: A");
    expect(html).toContain("Pool account A · on build-01");
    expect(renderToStaticMarkup(createElement(SessionAccountChip, { session: base }))).toBe("");
  });

  it("renders a label as text, never as markup (T-07.18-12-02)", () => {
    const html = renderToStaticMarkup(
      createElement(SessionAccountChip, { session: { ...base, poolAccount: account("<b>x</b>") } }),
    );
    expect(html).not.toContain("<b>");
    expect(html).toContain("&lt;b&gt;x&lt;/b&gt;");
  });
});

describe("session header execution context", () => {
  const effective = {
    model: "active-model",
    permissionMode: "plan",
    effort: null,
    contextWindow: null,
    fastMode: null,
    fastModeState: null,
    fastModeReason: null,
    serviceTier: null,
    at: "2026-01-01T00:00:00Z",
  };
  const base = {
    id: "session",
    projectId: "repo",
    projectName: "repo-name",
    deviceName: "studio",
    deviceOnline: true,
    runtime: "claude-code",
    status: "idle",
    branch: "approved-branch",
    permissionMode: "default",
    settings: { effective, requested: { model: "next-model", permissionMode: "default" }, pending: true },
  } as const;
  const render = (session: Parameters<typeof SessionContext>[0]["session"], view = true) =>
    renderToStaticMarkup(createElement(SessionContext, { session, canViewChanges: view }));

  it("separates pending changes from the current report and ignores a stale request", () => {
    const html = render(base);
    expect(html).toContain("Claude Code");
    expect(html).toContain("active-model");
    expect(html).toContain("Plan only");
    expect(html).toContain("Pending");
    expect(html).toContain("next-model");
    expect(html).toContain("Ask first");
    expect(html).toContain("approved-branch");
    const stable = render({ ...base, settings: { ...base.settings, pending: false } });
    expect(stable).not.toContain("next-model");
    expect(stable).not.toContain("Pending");
  });

  it("never claims the requested model is running before a device report", () => {
    const html = render({ ...base, settings: { ...base.settings, pending: false, effective: null } });
    expect(html).toContain("Model unknown");
    expect(html).not.toContain("next-model");
    expect(html).toContain("Ask first");
  });

  it("omits the model placeholder after startup fails but retains a reported model", () => {
    const failed = { ...base, runtime: "codex", status: "failed" } as const;
    const html = render({ ...failed, settings: { ...base.settings, effective: null, pending: false } });
    expect(html).toContain("Codex");
    expect(html).not.toMatch(/Model unknown|next-model/);
    expect(render(failed)).toContain("active-model");
  });

  it("renders the current device with an offline indication even after the host reconnects", () => {
    expect(render(base)).toContain('aria-label="Online"');
    const html = render({
      ...base,
      status: "host_offline",
      offlineSince: effective.at,
      deviceName: "replacement",
    });
    expect(html).toContain("replacement");
    expect(html).not.toContain("studio");
    expect(html).toContain('aria-label="Offline"');
    expect(render({ ...base, deviceOnline: false })).toContain('aria-label="Offline"');
  });

  it("withholds branch text and its tooltip for a missing read, a private folder or a scratch session", () => {
    expect(render(base, false)).not.toContain("approved-branch");
    expect(render({ ...base, id: base.projectId })).not.toContain("approved-branch");
    expect(render({ ...base, scratch: { expiresAt: effective.at, deviceName: "studio" } })).not.toContain(
      "approved-branch",
    );
  });

  it("names a visible team and never falls back to a hidden project title or link", () => {
    const teamProject = { id: "team", name: "shared-team" };
    expect(sessionProject({ ...base, teamProject })).toEqual({
      name: "shared-team",
      href: "/work-zone/projects/team",
    });
    expect(sessionProject({ ...base, teamProject, teamProjectHidden: true })).toEqual({
      name: "Project unavailable",
      href: null,
    });
    expect(sessionProject({ ...base, id: base.projectId })).toEqual({ name: "Private folder", href: null });
    expect(sessionProject(base)).toEqual({ name: base.projectName, href: null });
  });
});

/** 07.13-16 (D-15): the Browser tab beside Queue and Changes, only while the session's browser is available. */
describe("session panel tabs", () => {
  it("validates remembered panels against the current reader and never restores a browser", () => {
    const allowed = panelTabsOf({ status: "available", live: true }, true);
    expect(restoreSessionPanel("queue", allowed)).toBe("queue");
    expect(restoreSessionPanel("changes", allowed)).toBe("changes");
    expect(restoreSessionPanel("changes", panelTabsOf(undefined))).toBeNull();
    for (const value of ["browser", "Browser", "unknown", "__proto__", "[]", "", null])
      expect(restoreSessionPanel(value, allowed)).toBeNull();
  });

  it("keeps the session usable when a storage read is refused", () => {
    const blocked = () => {
      throw new Error("Storage unavailable");
    };
    expect(restoreSessionPanel(blocked, ["queue"])).toBeNull();
  });

  const tabs = (browser: Parameters<typeof panelTabsOf>[0]) =>
    renderToStaticMarkup(
      createElement(PanelTabs, {
        tab: "queue",
        onTab: () => undefined,
        queued: 0,
        changesCount: 0,
        browser,
        showChanges: true,
      }),
    );

  it.each([false, undefined])("hides changes and its count when the grant is %s", (showChanges) => {
    const html = renderToStaticMarkup(
      createElement(PanelTabs, {
        tab: "queue",
        onTab: () => undefined,
        queued: 1,
        changesCount: 732,
        browser: { status: "available", live: false },
        ...(showChanges === undefined ? {} : { showChanges }),
      }),
    );
    expect(html).toContain("tab-queue");
    expect(html).toContain("tab-browser");
    expect(html).not.toContain("tab-changes");
    expect(html).not.toContain("732");
  });

  it("lists Browser when the browser is available, live or not", () => {
    expect(panelTabsOf({ status: "available", live: false }, true)).toEqual(["queue", "changes", "browser"]);
    const html = tabs({ status: "available", live: true });
    expect(html).toContain('data-testid="tab-browser"');
    expect(html).toContain("Browser");
    expect(html).toContain('role="tab"');
  });

  it("leaves Browser out when it is off, needs an update, or an older API sends nothing", () => {
    for (const status of ["off_policy", "off_device", "update_device"] as const) {
      expect(panelTabsOf({ status, live: false }, true)).toEqual(["queue", "changes"]);
      expect(tabs({ status, live: false })).not.toContain("tab-browser");
    }
    expect(panelTabsOf(undefined, true)).toEqual(["queue", "changes"]);
    expect(tabs(undefined)).not.toContain("Browser");
  });

  it("every tab is a keyboard-reachable button at least 44 px tall (the phone sheet's touch rule)", () => {
    const html = tabs({ status: "available", live: false });
    expect(html.match(/<button [^>]*role="tab"/g)).toHaveLength(3);
    expect(html.match(/ min-h-11 /g)).toHaveLength(3);
    expect(html.match(/<button [^>]*aria-selected="true"/g)).toHaveLength(1);
  });
});

describe("delayed checkout in an existing session", () => {
  const live = {
    id: "first",
    status: "provisioning",
    createdBy: "owner",
    deviceOnline: true,
    worktree: false,
  } as const;
  const options = {
    viewerId: "owner",
    detailId: "first",
    canPrompt: true,
    leftProject: false,
    privateFolder: false,
  };
  it("anchors a delayed decision to the live session and the same viewer after reload", () => {
    expect(isCheckoutSession(live, options)).toBe(true);
    expect(isCheckoutSession(live, { ...options, detailId: "next" })).toBe(false);
    expect(isCheckoutSession(live, { ...options, viewerId: null })).toBe(false);
    expect(isCheckoutSession(live, { ...options, viewerId: "other" })).toBe(false);
    expect(isCheckoutSession({ ...live, createdBy: "other" }, options)).toBe(false);
  });
  it("immediately retires the action on revocation, disconnection or completion", () => {
    expect(isCheckoutSession(live, { ...options, canPrompt: false })).toBe(false);
    expect(isCheckoutSession(live, { ...options, leftProject: true })).toBe(false);
    expect(isCheckoutSession(live, { ...options, privateFolder: true })).toBe(false);
    expect(isCheckoutSession({ ...live, deviceOnline: false }, options)).toBe(false);
    expect(isCheckoutSession({ ...live, status: "idle" }, options)).toBe(false);
    expect(isCheckoutSession({ ...live, worktree: true }, options)).toBe(false);
  });
});

it("suppresses the old row grants until both views agree after reconnect", () => {
  const actions = {
    p: { edit: true, cancel: false, reorder: false, priority: false, runNext: false, steer: false },
  };
  const session = { id: "s", queueRevision: 6 } as WorkSession;
  const state = {
    session,
    promptActions: actions,
    events: [],
    approvals: [],
    prompts: [],
    lastSeq: 5,
    changes: null,
    streaming: {},
  };
  const detail = { session, promptActions: actions };
  expect(queueWithRights(state, detail, true)).toBe(state);
  expect(queueWithRights(state, detail, false).promptActions).toBeUndefined();
  expect(queueWithRights(state, { session }, true).promptActions).toBeUndefined();
  expect(
    queueWithRights(state, { ...detail, session: { ...session, id: "other" } }, true).promptActions,
  ).toBeUndefined();
  expect(
    queueWithRights(state, { ...detail, session: { ...session, queueRevision: 7 } }, true).promptActions,
  ).toBeUndefined();
  expect(queueWithRights({ ...state, queueReadThrough: 6 }, detail, true).promptActions).toBeUndefined();
  const revoked = { ...detail, promptActions: { p: { ...actions.p, edit: false } } };
  expect(queueWithRights(state, revoked, true).promptActions?.p?.edit).toBeFalsy();
});

describe("Work Zone presence header", () => {
  it("follow survives refresh and an old response cannot restore it", async () => {
    const id = "0199f1c2-7a4b-7c3d-9e8f-123456789abc";
    const identity = { organization: { id: "tenant" }, user: { id: "reader" }, sessionId: "login" };
    const qc = new QueryClient();
    qc.setQueryData(queryKeys.me, identity);
    const viewer = currentCheckoutViewer(qc)!;
    const controller = new AbortController();
    let following = false;
    const read = () => ({ session: { id, deviceOnline: false }, viewerCan: [], following });
    const key = wzKeys.session(id);
    qc.setQueryData(key, read());
    const observer = new QueryObserver(qc, {
      queryKey: key,
      queryFn: async () => read(),
      staleTime: Infinity,
    });
    const stop = observer.subscribe(() => {});
    const late = Promise.withResolvers<Response>();
    const requests: string[] = [];
    const fetch = vi.fn(async (path: string, opts: RequestInit) => {
      expect(path.endsWith(`/api/v1/work-sessions/${id}/follow`)).toBe(true);
      expect(opts.body).toBeUndefined();
      requests.push(opts.method!);
      if (requests.length === 3) return late.promise;
      following = opts.method === "PUT";
      return Response.json({ sessionId: id, following });
    });
    vi.stubGlobal("fetch", fetch);
    const change = (enabled: boolean) => changeWorkSessionFollow(qc, viewer, id, enabled, controller.signal);
    try {
      expect(await change(true)).toBe("saved");
      expect(observer.getCurrentResult().data?.following).toBe(true);
      await observer.refetch();
      expect(observer.getCurrentResult().data?.following).toBe(true);
      expect(await change(false)).toBe("saved");
      expect(observer.getCurrentResult().data?.following).toBe(false);
      const pending = change(true);
      await vi.waitFor(() => expect(requests).toEqual(["PUT", "DELETE", "PUT"]));
      // Another tab unfollowed while the first tab's success receipt was in flight.
      await observer.refetch();
      late.resolve(Response.json({ sessionId: id, following: true }));
      expect(await pending).toBe("conflict");
      expect(observer.getCurrentResult().data?.following).toBe(false);
      for (const value of [
        { ...identity, sessionId: "other" },
        { ...identity, user: { id: "peer" } },
        { ...identity, organization: { id: "elsewhere" } },
      ]) {
        qc.setQueryData(queryKeys.me, value);
        expect(await change(true)).toBe("discarded");
      }
      qc.setQueryData(queryKeys.me, identity);
      controller.abort();
      expect(await change(true)).toBe("discarded");
      expect(requests).toHaveLength(3);
    } finally {
      stop();
      qc.clear();
      vi.unstubAllGlobals();
    }
  });

  it("exposes five localized states, keeping passive readers and chat distinct", () => {
    const person = { userId: "reader", state: "online" as const, name: "Reader", avatarUrl: null };
    const render = (label?: string, away = false) =>
      renderToStaticMarkup(
        createElement(PresenceStack, { people: [{ ...person, state: away ? "away" : "online", label }] }),
      );
    for (const [state, label, translated] of [
      ["controlling", "Controlling", "Al mando"],
      ["viewing_diff", "Viewing diff", "Viendo cambios"],
      ["typing", "Typing", "Escribiendo"],
      ["following", "Following", "Siguiendo"],
      ["away", "Away", "Ausente"],
    ] as const) {
      const member = state === "away" ? { ...person, state } : { ...person, activity: state };
      expect(workPresenceLabel(member, "en")).toBe(label);
      expect(workPresenceLabel(member, "es-CO")).toBe(translated);
      const markup = render(label, state === "away");
      expect(markup).toContain(`aria-label="${label}"`);
      expect(markup).toContain(`title="Reader · ${label}"`);
    }
    expect(workPresenceLabel(person, "en")).toBe("Active");
    const chat = render();
    expect(chat).toContain('aria-label="1 here now"');
    expect(chat).toContain('aria-label="Active"');
    expect(chat).not.toContain("Following");
    expect(render(undefined, true)).toContain('aria-label="Away"');
  });

  it("never reports work from a blurred, read-only or disconnected composer", () => {
    const ready = { connected: true, focused: true, typing: true, canType: true, viewingDiff: false };
    expect(workSignal(ready)).toBe("typing");
    expect(workSignal({ ...ready, focused: false })).toBe("away");
    expect(workSignal({ ...ready, canType: false })).toBe("passive");
    expect(workSignal({ ...ready, viewingDiff: true })).toBe("viewing_diff");
    expect(workSignal({ ...ready, connected: false })).toBeNull();
  });
});
