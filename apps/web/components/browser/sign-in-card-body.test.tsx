import type {
  AgentCard,
  AgentCardBrowserSignInLink,
  BrowserSignInStep,
  BrowserSignInView,
} from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AgentCardView } from "@/components/chat/agent-card";
import { shownStep } from "@/lib/browser-signin";
import { signInAnnouncement, signInExpiresIn, signInStatusOf } from "./sign-in-card-body";

/**
 * The "Sign in needed" card (07.8-26; D-07, D-08, R1, UI-SPEC Surface 2), rendered by `AgentCardView` for kind
 * `browser`: every state of the states table, the requester's actions and everyone else's line, the host from the
 * page and the bot's reason as quoted plain text. Static markup in node, like the other web tests.
 */

const MESSAGE_ID = "0199f1c2-7a4b-7c3d-9e8f-00000000c0de";
const SAM = "0199f1c2-7a4b-7c3d-9e8f-0000000005a3";
const ALEX = "0199f1c2-7a4b-7c3d-9e8f-00000000a1e3";
const CONTEXT = "0199f1c2-7a4b-7c3d-9e8f-0000000c0e7e";
const SCOUT = { id: "0199f1c2-7a4b-7c3d-9e8f-000000000001", name: "Scout", avatarUrl: null };
const HOST = "panel.fake.test";
const REASON = "I need the orders dashboard, which needs your account.";
const MIN = 60_000;

function link(over: Partial<AgentCardBrowserSignInLink> = {}): AgentCardBrowserSignInLink {
  return {
    contextId: CONTEXT,
    host: HOST,
    secure: true,
    requesterId: SAM,
    status: "waiting",
    expiresAt: new Date(Date.now() + 15 * MIN - 500).toISOString(),
    sessionExpiresAt: null,
    stopReason: null,
    requesterName: "Sam Lee",
    decidedAt: null,
    ...over,
  };
}

function card(l: AgentCardBrowserSignInLink, viewerCan: AgentCard["viewerCan"] = ["follow"]): AgentCard {
  return {
    kind: "browser",
    title: `Sign in to ${l.host}`,
    fields: [
      { label: "Site", value: l.host },
      { label: "Why", value: REASON },
    ],
    status: "pending",
    actions: [],
    version: 1,
    decision: null,
    updatedAt: new Date().toISOString(),
    platformOwned: true,
    viewerCan,
    browserSignIn: l,
  };
}

type StepField = BrowserSignInStep["fields"][number];
const USER: StepField = {
  id: "username",
  kind: "username",
  label: "Work email",
  page: "Work email",
  secret: false,
};
const PASSWORD: StepField = {
  id: "password",
  kind: "password",
  label: "Password",
  page: "Password",
  secret: true,
};
const CODE: StepField = { id: "code", kind: "code", label: "Code", page: "Code", secret: false };

const view = (step: Partial<BrowserSignInStep> | null, over: Partial<BrowserSignInView> = {}) =>
  ({
    status: "waiting",
    stepNo: 1,
    step: step && {
      kind: "credentials",
      origin: `https://${HOST}`,
      secure: true,
      fields: [USER, PASSWORD],
      options: [],
      submit: null,
      remember: null,
      message: null,
      refused: false,
      number: null,
      ...step,
    },
    expiresAt: new Date(Date.now() + 15 * MIN).toISOString(),
    save: true,
    busy: false,
    note: null,
    saved: [],
    since: null,
    ...over,
  }) satisfies BrowserSignInView;

function render(c: AgentCard, me: string, v?: BrowserSignInView): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(["me"], { user: { id: me }, organization: { id: "01a11635-d6e7-7c87-9f17-b6b1dc048900" } });
  const l = c.browserSignIn;
  if (v && l) qc.setQueryData(["browser-signin", MESSAGE_ID, l.step?.no ?? 0, l.status], v);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <AgentCardView
        messageId={MESSAGE_ID}
        card={c}
        summary={`Scout needs someone to sign in to ${HOST} to continue.`}
        authorName="Scout"
        author={SCOUT}
      />
    </QueryClientProvider>,
  );
}

/** The visible text of the markup (tags dropped, entities for quotes decoded). */
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ");
const buttons = (html: string) =>
  [...html.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/g)].map((m) =>
    (m[1] ?? "").replace(/<[^>]+>/g, "").trim(),
  );
const testIds = (html: string) => [...html.matchAll(/data-testid="([^"]+)"/g)].map((m) => m[1]);

describe("SignInCardBody: waiting", () => {
  it("the requester: kind, workspace badge, pill, title, site from the page, the reason quoted, assurance, timer, actions", () => {
    const html = render(card(link(), ["follow", "sign_in"]), SAM, view({}));
    const t = text(html);
    expect(html).toContain('data-kind="browser"');
    expect(t).toContain("Sign-in");
    expect(t).toContain("Created by the workspace");
    expect(html).toMatch(/data-testid="agent-card-status" data-status="waiting"[^>]*>[\s\S]*?Sign-in needed/);
    expect(t).toContain(`Sign in to ${HOST}`);
    expect(html).toContain('data-testid="signin-host"');
    expect(html).toContain('data-secure="true"');
    expect(t).toContain(`“${REASON}”`);
    expect(t).toContain(`It goes encrypted to ${HOST} and nowhere else. Scout never sees it.`);
    expect(t).toContain("Expires in 15 min");
    expect(buttons(html)).toEqual(
      expect.arrayContaining(["Continue", "Do it on the page instead", "Not now"]),
    );
    expect(buttons(html)).not.toContain("Open and sign in");
    expect(t).not.toContain("can sign in here");
    // The generic field list is not rendered for this card (the body owns Site and Why).
    expect(testIds(html)).not.toContain("agent-card-fields");
  });

  it("anyone else: 'Only {person} can sign in here.' and no action", () => {
    const html = render(card(link(), ["follow"]), ALEX);
    expect(text(html)).toContain("Only Sam Lee can sign in here.");
    expect(text(html)).toContain("Scout never sees what Sam Lee types.");
    expect(html).not.toContain("<input");
    expect(buttons(html)).not.toContain("Open and sign in");
    expect(buttons(html)).not.toContain("Not now");
  });

  it("the bot's reason is text: markup in it is shown, never rendered", () => {
    const l = link();
    const c = card(l, ["sign_in"]);
    c.fields = [
      { label: "Site", value: HOST },
      { label: "Why", value: '<a href="https://evil.example">Click</a>' },
    ];
    const html = render(c, SAM);
    expect(html).not.toContain('href="https://evil.example"');
    expect(html).toContain("&lt;a href=");
  });
});

describe("SignInCardBody: the step the page is at (ADR-0152)", () => {
  const mine = (v: BrowserSignInView) => render(card(link(), ["sign_in"]), SAM, v);
  const inputs = (html: string) => [...html.matchAll(/<input\b[^>]*>/g)].map((m) => m[0]);

  it("asks what the bot described: the fields, masked where the page hides them", () => {
    const html = mine(view({}));
    expect(text(html)).toContain("Enter your account");
    expect(text(html)).toContain("Work email");
    expect(text(html)).toMatch(/Password/);
    const password = inputs(html).find((i) => i.includes('name="password"'));
    expect(password).toContain('type="password"');
    expect(password).toContain('autoComplete="new-password"');
    expect(html).toContain('aria-label="Show password"');
    expect(inputs(html).find((i) => i.includes("checkbox"))).toContain("checked");
    expect(text(html)).toContain("Save it for next time");
    expect(text(html)).toContain("Scout then signs in here by itself, for you only. Codes are never saved.");
  });

  it("a code is one field: no save choice, and never a number pad a backup code can't be typed on", () => {
    const html = mine(view({ kind: "code", fields: [CODE] }));
    expect(text(html)).toContain("Enter the code");
    expect(inputs(html)).toHaveLength(1);
    expect(inputs(html)[0]).toContain('autoComplete="one-time-code"');
    expect(inputs(html)[0]).toContain('inputMode="text"');
    expect(text(html)).not.toContain("Save it");
  });

  it("what the bot says is said to be the bot's, as text", () => {
    const html = mine(
      view({
        kind: "code",
        fields: [CODE],
        message: 'Sent to s•••@x.test <a href="https://evil.example">x</a>',
      }),
    );
    expect(text(html)).toContain("Scout: “Sent to s•••@x.test");
    expect(html).not.toContain('href="https://evil.example"');
  });

  it("the site's own words stand next to the bot's when they differ, and only then", () => {
    const user = { ...USER, label: "Phone number", page: "Telefoonnummer" };
    const html = mine(view({ fields: [user, PASSWORD] }));
    expect(text(html)).toContain("Phone number");
    expect(text(html)).toContain("On the page: “Telefoonnummer”");
    expect(testIds(mine(view({})))).not.toContain("signin-on-page");
    const ways = mine(
      view({ kind: "choice", fields: [], options: [{ id: "o1", label: "Text me", page: "Stuur een sms" }] }),
    );
    expect(text(ways)).toContain("On the page: “Stuur een sms”");
    // Only the bot's word for it: said, so nobody takes it for the site's.
    const icon = mine(
      view({ kind: "choice", fields: [], options: [{ id: "o1", label: "Text me", page: "" }] }),
    );
    expect(text(icon)).toContain("The page gives it no name.");
  });

  it("a field the page hides is hidden here too, whatever the bot took it for", () => {
    const html = mine(view({ fields: [{ ...USER, secret: true }] }));
    expect(inputs(html).find((i) => i.includes('name="username"'))).toContain('type="password"');
  });

  it("a field that is no account, password or code says who is asking and what never to answer", () => {
    const where: StepField = {
      id: "f1",
      kind: "text",
      label: "Workspace address",
      page: "Workspace address",
      secret: false,
    };
    const html = mine(view({ kind: "identifier", fields: [where] }));
    expect(text(html)).toContain(`Answer only if you expect ${HOST} to ask you this.`);
    expect(text(html)).toContain("Never a card or an identity document.");
    expect(text(mine(view({})))).not.toContain("Answer only if you expect");
  });

  it("says which button it presses and which box it ticks there", () => {
    const html = mine(view({ submit: "Log in", remember: "Keep me signed in" }));
    expect(text(html)).toContain("Continue presses “Log in” there and ticks “Keep me signed in”.");
    expect(text(mine(view({ submit: "Log in" }, { save: false })))).toContain(
      "Continue presses “Log in” there.",
    );
  });

  it("a refused answer says so, and nothing typed comes back in the markup", () => {
    const html = mine(view({ refused: true }, { stepNo: 2 }));
    expect(html).toContain('role="alert"');
    expect(text(html)).toContain(`${HOST} didn’t accept it. Check it and try again.`);
    expect(html).not.toMatch(/value="[^"]+"/);
    expect(mine(view({}))).not.toContain('role="alert"');
  });

  it("while the bot reads the page nothing is asked; a slow one can be asked again", () => {
    const none = { kind: "none", fields: [] } as Partial<BrowserSignInStep>;
    const l = link({ step: { no: 1, kind: "none" } });
    const at = (ms: number) =>
      render(card(l, ["sign_in"]), SAM, view(none, { since: new Date(Date.now() - ms).toISOString() }));
    const html = at(1_000);
    expect(text(html)).toContain("Scout is reading what the page asks now.");
    expect(html).toMatch(/data-testid="agent-card-status"[^>]*>[\s\S]*?Checking…/);
    expect(html).not.toContain("<input");
    expect(testIds(html)).not.toContain("signin-look-again");
    const slow = at(60_000);
    expect(text(slow)).toContain("Scout is taking longer than usual to read the page.");
    expect(buttons(slow)).toEqual(
      expect.arrayContaining(["Look again", "Do it on the page instead", "Not now"]),
    );
  });

  it("names the exact address the answer goes to, and says so when it is not the card's site", () => {
    expect(mine(view({}))).not.toContain('data-testid="signin-elsewhere"');
    const html = mine(view({ origin: "https://login.provider.test", refused: true }));
    expect(text(html)).toContain(`${HOST} sent the sign-in to another address. Check that you know it:`);
    expect(html).toMatch(/data-testid="signin-at[^"]*"[^>]*>[\s\S]*?login\.provider\.test/);
    expect(text(html)).toContain("It goes encrypted to login.provider.test and nowhere else.");
    expect(text(html)).toContain("login.provider.test didn’t accept it");
    expect(text(html)).not.toContain(`encrypted to ${HOST}`);
    // An origin the card can't name is never asked for here.
    expect(mine(view({ origin: "http://panel.fake.test" }))).not.toContain("<input");
  });

  it("a choice lists the site's options; a phone approval shows the number and that it goes on by itself", () => {
    const choice = mine(
      view({
        kind: "choice",
        fields: [],
        options: [
          { id: "o1", label: "Text me at •••12", page: "Text me at •••12" },
          { id: "o2", label: "Use my authenticator app", page: "Use my authenticator app" },
        ],
      }),
    );
    expect(buttons(choice)).toEqual(
      expect.arrayContaining(["Text me at •••12", "Use my authenticator app", "Not now"]),
    );
    const approval = mine(view({ kind: "approval", fields: [], number: "42" }));
    expect(approval).toMatch(/data-testid="signin-number"[^>]*>42</);
    expect(text(approval)).toContain("This card continues by itself once you approve it.");
    expect(buttons(approval)).toContain("I approved it");
  });

  it("saved sign-ins are offered by name", () => {
    const saved = [{ id: ALEX, alias: "sam@acme.test" }];
    expect(buttons(mine(view({}, { saved })))).toContain("sam@acme.test");
  });

  it("while an answer goes in nothing can be sent twice", () => {
    const html = mine(view({}, { busy: true }));
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*data-testid="signin-submit"/);
    expect(text(html)).toContain("Signing in…");
  });

  it("a page the card can't ask about goes to the live view, with the bot's why when it gave one", () => {
    for (const v of [
      view(null),
      view({ kind: "captcha", fields: [] }),
      view({ kind: "unknown", fields: [] }),
    ]) {
      const html = mine(v);
      expect(buttons(html)).toEqual(expect.arrayContaining(["Open and sign in", "Not now"]));
      expect(html).not.toContain("<input");
    }
    const why = mine(view({ kind: "captcha", fields: [], message: "It asks you to turn a puzzle piece." }));
    expect(text(why)).toContain("Do this step on the page");
    expect(text(why)).toContain("Scout: “It asks you to turn a puzzle piece.”");
    expect(buttons(why)).toContain("Open and sign in");
    const again = mine(view({ kind: "unknown", fields: [], refused: true }));
    expect(text(again)).toContain("After a few tries a site may lock the account");
  });

  it("the site's other ways stay under a code, a password or a phone approval", () => {
    const options = [{ id: "o1", label: "Use another way", page: "Use another way" }];
    for (const step of [
      { kind: "code", fields: [CODE] },
      { kind: "approval", fields: [], number: "42" },
    ] as Partial<BrowserSignInStep>[]) {
      const html = mine(view({ ...step, options }));
      expect(testIds(html)).toContain("signin-other-ways");
      expect(buttons(html)).toContain("Use another way");
    }
    expect(testIds(mine(view({})))).not.toContain("signin-other-ways");
  });

  it("says why it is asked again, and when the sign-in ended somewhere else", () => {
    expect(text(mine(view({}, { note: "changed", stepNo: 2 })))).toContain(
      "The page changed before the answer went in.",
    );
    // The answer is on the page and nobody sent it: only the page goes on, and the card says why.
    const held = mine(view({ kind: "unknown", fields: [] }, { note: "not_sent" }));
    expect(text(held)).toContain("Your answer is on the page, but it was not sent");
    expect(buttons(held)).toContain("Open and sign in");
    expect(held).not.toContain("<input");
    const away = mine(view(null, { note: "elsewhere" }));
    expect(text(away)).toContain("The sign-in ended on another site.");
    expect(buttons(away)).toContain("Open and sign in");
    // Signed in: nothing is asked any more, whatever the card still reads.
    expect(testIds(mine(view(null, { status: "signed_in" })))).not.toContain("signin-manual");
  });

  it("the newest step wins, and why an answer was not written stays with its step", () => {
    const read = view({}, { stepNo: 2 });
    const answered = view({ kind: "code" }, { stepNo: 3 });
    expect(shownStep(read, null)).toBe(read);
    expect(shownStep(read, answered)).toBe(answered);
    expect(shownStep(view({}, { stepNo: 4 }), answered)?.stepNo).toBe(4);
    expect(shownStep(read, { ...read, note: "changed" })?.note).toBe("changed");
    expect(shownStep(view({}, { stepNo: 3 }), { ...read, note: "changed" })?.note).toBe(null);
  });
});

describe("SignInCardBody: every other state of the states table", () => {
  it("signing in: the requester reads 'You're signing in.' with Return to sign-in; others read '{person} is signing in.'", () => {
    const l = link({ status: "signing_in" });
    const mine = render(card(l, ["sign_in"]), SAM);
    expect(mine).toMatch(/data-status="signing_in"[^>]*>[\s\S]*?Signing in…/);
    expect(text(mine)).toContain("You're signing in.");
    expect(buttons(mine)).toContain("Return to sign-in");
    const theirs = render(card(l, []), ALEX);
    expect(text(theirs)).toContain("Sam Lee is signing in.");
    expect(buttons(theirs)).not.toContain("Return to sign-in");
  });

  it("signed in: until when, Manage in Keychain and who signed in, for the requester; one line for anyone else", () => {
    const l = link({
      status: "signed_in",
      sessionExpiresAt: "2026-10-29T10:00:00.000Z",
      decidedAt: "2026-10-22T10:05:00.000Z",
    });
    const mine = render(card(l, []), SAM);
    expect(mine).toMatch(/data-status="signed_in"[^>]*>[\s\S]*?Signed in/);
    expect(text(mine)).toContain("Signed in until Oct 29. Scout continues.");
    expect(mine).toContain('href="/settings/keychain#browser-sessions"');
    expect(text(mine)).toContain("Manage in Keychain");
    expect(text(mine)).toContain("Signed in by Sam Lee");
    const theirs = render(card(l, []), ALEX);
    expect(text(theirs)).toContain("Sam Lee signed in. Scout continues.");
    expect(theirs).not.toContain("/settings/keychain");
  });

  it("not confirmed: nobody reads that they are in", () => {
    const l = link({ status: "signed_in", note: "unconfirmed", decidedAt: "2026-10-22T10:05:00.000Z" });
    const mine = render(card(l, []), SAM);
    expect(mine).toMatch(/data-testid="agent-card-status"[^>]*>[\s\S]*?Not confirmed/);
    expect(text(mine)).toContain(`Scout couldn’t confirm that ${HOST} let you in`);
    expect(text(mine)).not.toContain("Signed in");
    expect(text(render(card(l, []), ALEX))).toContain(`${HOST} let Sam Lee in`);
  });

  it("refused by the site: said as such, with no button to try again", () => {
    const html = render(card(link({ status: "stopped", note: "blocked" }), []), SAM);
    expect(html).toMatch(/data-testid="agent-card-status"[^>]*>[\s\S]*?Refused by the site/);
    expect(text(html)).toContain(`${HOST} doesn’t let Scout’s browser in.`);
    expect(testIds(html)).not.toContain("signin-open");
  });

  it("skipped, expired (also before the sweep wrote it) and stopped", () => {
    const skipped = render(card(link({ status: "skipped" }), []), SAM);
    expect(skipped).toMatch(/data-status="skipped"[^>]*>[\s\S]*?Skipped/);
    expect(text(skipped)).toContain("Sam Lee didn't sign in. Scout was told.");

    const expired = render(card(link({ status: "expired" }), []), SAM);
    expect(expired).toMatch(/data-status="expired"[^>]*>[\s\S]*?Expired/);
    expect(text(expired)).toContain("No one signed in within 15 minutes. Ask Scout again.");
    const late = render(
      card(link({ expiresAt: new Date(Date.now() - 1000).toISOString() }), ["sign_in"]),
      SAM,
    );
    expect(late).toContain('data-status="expired"');
    expect(buttons(late)).not.toContain("Open and sign in");

    const stopped = render(card(link({ status: "stopped", stopReason: "kill_switch" }), []), SAM);
    expect(stopped).toMatch(/data-status="stopped"[^>]*>[\s\S]*?Stopped/);
    expect(text(stopped)).toContain("An admin stopped all bot browsers.");

    // ADR-0172: the bot asked again, and a newer card took over.
    const moved = render(card(link({ status: "stopped", stopReason: null }), []), SAM);
    expect(text(moved)).toContain("Scout asked again. Answer the newer card below.");
  });

  it("an ordinary card is unchanged by the sign-in branch", () => {
    const c: AgentCard = {
      ...card(link(), []),
      kind: "generic",
      platformOwned: undefined,
      browserSignIn: undefined,
    };
    const html = render(c, SAM);
    expect(testIds(html)).toContain("agent-card-fields");
    expect(testIds(html)).not.toContain("signin-card");
    expect(text(html)).not.toContain("Created by the workspace");
  });
});

describe("the countdown", () => {
  const at = Date.parse("2026-10-22T10:00:00.000Z");
  const iso = (ms: number) => new Date(at + ms).toISOString();
  it("minutes, then seconds under one minute, then expired", () => {
    expect(signInExpiresIn(iso(15 * MIN), at)).toBe("Expires in 15 min");
    expect(signInExpiresIn(iso(14 * MIN + 1), at)).toBe("Expires in 15 min");
    expect(signInExpiresIn(iso(61_000), at)).toBe("Expires in 2 min");
    expect(signInExpiresIn(iso(59_000), at)).toBe("Expires in 59 s");
    expect(signInExpiresIn(iso(0), at)).toBe("Expired");
  });
  it("announced only at 5 and 1 minutes", () => {
    expect(signInAnnouncement(iso(5 * MIN), at)).toBe("This sign-in expires in 5 minutes.");
    expect(signInAnnouncement(iso(3 * MIN + 30_000), at)).toBe(null);
    expect(signInAnnouncement(iso(MIN), at)).toBe("This sign-in expires in 1 minute.");
    expect(signInAnnouncement(iso(30_000), at)).toBe("This sign-in expires in 1 minute.");
    expect(signInAnnouncement(iso(10 * MIN), at)).toBe(null);
  });
  it("a waiting sign-in past its expiry reads expired; a decided one keeps its status", () => {
    expect(signInStatusOf(link({ expiresAt: iso(-1) }), at)).toBe("expired");
    expect(signInStatusOf(link({ status: "signing_in", expiresAt: iso(-1) }), at)).toBe("expired");
    expect(signInStatusOf(link({ status: "signed_in", expiresAt: iso(-1) }), at)).toBe("signed_in");
    expect(signInStatusOf(link({ expiresAt: iso(MIN) }), at)).toBe("waiting");
  });
});
