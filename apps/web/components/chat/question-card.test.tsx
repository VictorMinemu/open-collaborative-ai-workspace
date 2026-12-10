import type { Message, MessagePage, QuestionView } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "@/lib/api";
import {
  QuestionCard,
  QuestionCardView,
  type QuestionCardViewProps,
  questionErrorText,
  questionExpiresText,
  questionPillOf,
} from "./question-card";

/**
 * The question card (07.24 D-10…D-12, UI-SPEC § 5): the asked person answers with one tap or a short text, everyone else
 * sees the options as text and that the agent waits for that person, and a lost race on a second device reads "Already
 * answered". Static markup in node, as the web project's component tests do.
 */

const NOW = new Date("2026-12-10T12:00:00.000Z").getTime();
const DAY = 24 * 3_600_000;
const at = (ms: number) => new Date(NOW + ms).toISOString();
const id = (n: number) => `7a1e2b3c-4d5e-4f60-8a71-${n.toString(16).padStart(12, "0")}`;
const MESSAGE_ID = id(1);
const SAM = id(10);
const LEE = id(11);
const AGENT = id(20);
const ANSWER_MESSAGE = id(30);
const CONVERSATION = id(40);

function view(over: Partial<QuestionView> = {}): QuestionView {
  return {
    id: id(2),
    agentId: AGENT,
    askedUserId: SAM,
    question: "Which supplier should I contact first?",
    options: ["Acme", "Globex", "Initech", "Umbrella"],
    allowOther: true,
    state: "pending",
    answer: null,
    answeredBy: null,
    answeredAt: null,
    expiresAt: at(7 * DAY),
    canAnswer: true,
    ...over,
  };
}

const answered = (over: Partial<QuestionView> = {}): QuestionView =>
  view({
    state: "answered",
    canAnswer: false,
    answer: { option: 1, label: "Globex", messageId: ANSWER_MESSAGE },
    answeredBy: SAM,
    answeredAt: at(-5 * 60_000),
    ...over,
  });

function client(me: string, seed?: (qc: QueryClient) => void): QueryClient {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(["me"], { user: { id: me }, organization: { id: id(900) } });
  qc.setQueryData(["members"], {
    members: [
      { userId: SAM, displayName: "Sam Lee" },
      { userId: LEE, displayName: "Lee Park" },
    ],
  });
  seed?.(qc);
  return qc;
}

function render(
  question: QuestionView,
  me: string = SAM,
  variant: "chat" | "inbox" = "chat",
  seed?: (qc: QueryClient) => void,
): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={client(me, seed)}>
      <QuestionCard messageId={MESSAGE_ID} question={question} variant={variant} />
    </QueryClientProvider>,
  );
}

function renderView(over: Partial<QuestionCardViewProps> = {}): string {
  const props: QuestionCardViewProps = {
    question: view(),
    variant: "chat",
    asked: true,
    askedName: "Sam Lee",
    answeredName: "Sam Lee",
    answeredByMe: true,
    otherText: null,
    now: NOW,
    sending: null,
    already: false,
    otherOpen: false,
    draft: "",
    onPick: () => {},
    onOpenOther: () => {},
    onDraft: () => {},
    onCancelOther: () => {},
    onSendOther: () => {},
    ...over,
  };
  return renderToStaticMarkup(<QuestionCardView {...props} />);
}

/** The markup of the element with this test id (up to its own end tag is not needed: from its start). */
const inside = (html: string) => html.slice(html.indexOf('data-testid="question-card"'));
const count = (html: string, needle: string) => html.split(needle).length - 1;
const textOf = (html: string) => html.replace(/<[^>]+>/g, "");
/** The opening tag of the element with this test id. */
const tagOf = (html: string, testId: string) =>
  [...html.matchAll(/<[a-z]+\b[^>]*>/g)]
    .map((m) => m[0])
    .find((t) => t.includes(`data-testid="${testId}"`)) ?? "";

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterAll(() => {
  vi.useRealTimers();
});

describe("QuestionCard (UI-SPEC § 5.1, § 5.4)", () => {
  it("the asked person: one button per option, Other…, the footer and data-asked=me", () => {
    const html = render(view());
    expect(html).toContain('data-testid="question-card"');
    expect(html).toContain('data-state="pending"');
    expect(html).toContain('data-asked="me"');
    for (const i of [0, 1, 2, 3]) {
      expect(html).toMatch(new RegExp(`<button[^>]*data-testid="question-option"[^>]*data-index="${i}"`));
    }
    expect(count(html, 'data-testid="question-option"')).toBe(4);
    expect(html).toMatch(/<button[^>]*data-testid="question-other"/);
    expect(textOf(html)).toContain("Other…");
    expect(textOf(html)).toContain("Only you can answer. Expires in 7 days.");
    expect(html).not.toContain("question-waiting");
  });

  it("without allowOther there is no Other…", () => {
    const html = render(view({ allowOther: false }));
    expect(html).not.toContain("question-other");
    expect(count(html, 'data-testid="question-option"')).toBe(4);
  });

  it("anyone else: the options as text in a list, Waiting for {name}., no button at all", () => {
    const html = render(view({ canAnswer: false }), LEE);
    expect(html).toContain('data-asked="other"');
    expect(inside(html)).not.toContain("<button");
    expect(html).toMatch(/<ul[^>]*aria-label="Options"/);
    const list = html.slice(html.indexOf('aria-label="Options"'), html.indexOf("</ul>"));
    expect(count(list, "<li")).toBe(4);
    expect(html).toMatch(/data-testid="question-waiting"[^>]*>Waiting for Sam Lee\.</);
    expect(textOf(html)).not.toContain("Only you can answer");
    expect(html).not.toContain("question-other");
  });

  it("the asked person's controls follow canAnswer from the server, not the viewer's id alone", () => {
    // A view composed for another reader (canAnswer false) never offers buttons, even to the asked person.
    const html = render(view({ canAnswer: false }), SAM);
    expect(inside(html)).not.toContain("<button");
    expect(html).toContain('data-asked="me"');
  });

  it("answered with an option: the chosen chip only, and who answered what", () => {
    const html = render(answered(), LEE);
    expect(html).toContain('data-state="answered"');
    expect(inside(html)).not.toContain("<button");
    const chosen = [...html.matchAll(/<li[^>]*data-index="(\d)"[^>]*>/g)].map((m) => ({
      index: m[1],
      chosen: m[0].includes('data-chosen="true"'),
    }));
    expect(chosen).toEqual([
      { index: "0", chosen: false },
      { index: "1", chosen: true },
      { index: "2", chosen: false },
      { index: "3", chosen: false },
    ]);
    expect(textOf(html.slice(html.indexOf('data-testid="question-answered"')))).toContain(
      "Sam Lee answered «Globex»",
    );
  });

  it("the answerer reads You answered «{label}»", () => {
    const html = render(answered(), SAM);
    expect(textOf(html)).toContain("You answered «Globex»");
    expect(textOf(html)).not.toContain("Sam Lee answered");
  });

  it("answered with Other…: the person's words (from the conversation), no chosen chip", () => {
    const words = "Neither, call the old supplier";
    const html = render(
      answered({ answer: { option: null, label: null, messageId: ANSWER_MESSAGE } }),
      LEE,
      "chat",
      (qc) => {
        const page = {
          messages: [{ id: ANSWER_MESSAGE, body: words } as unknown as Message],
        } as unknown as MessagePage;
        qc.setQueryData(["chat", "messages", CONVERSATION], page);
      },
    );
    expect(html).not.toContain('data-chosen="true"');
    expect(textOf(html)).toContain("Sam Lee answered:");
    expect(textOf(html)).toContain(words);
  });

  it("expired: No answer — expired, chips only", () => {
    const html = render(view({ state: "expired", canAnswer: false }), SAM);
    expect(html).toContain('data-state="expired"');
    expect(html).toMatch(/data-testid="question-expired"/);
    expect(textOf(html)).toContain("No answer — expired");
    expect(inside(html)).not.toContain("<button");
  });

  it("a pending question past its expiry reads expired on the client too (no buttons)", () => {
    const html = render(view({ expiresAt: at(-60_000) }), SAM);
    expect(html).toContain('data-state="expired"');
    expect(inside(html)).not.toContain("<button");
  });

  it("question and labels are literal text: no Markdown, no HTML", () => {
    // The inbox variant carries the question itself; in a conversation the card's title does (agent-card.test).
    const html = render(
      view({ question: "**bold** <b>x</b>", options: ["<i>a</i>", "**b**"] }),
      SAM,
      "inbox",
    );
    expect(html).not.toContain("<strong");
    expect(html).not.toContain("<b>");
    expect(html).not.toContain("<i>");
    expect(html).toContain("**bold** &lt;b&gt;x&lt;/b&gt;");
    expect(html).toContain("&lt;i&gt;a&lt;/i&gt;");
  });
});

describe("QuestionCardView: answering (UI-SPEC § 5.2, § 5.3)", () => {
  it("while sending, the pressed option spins and every control is disabled", () => {
    const html = renderView({ sending: 2 });
    const buttons = [...html.matchAll(/<button[^>]*>/g)].map((m) => m[0]);
    expect(buttons.length).toBe(5);
    for (const b of buttons) expect(b).toContain('disabled=""');
    const pressed = html.slice(html.indexOf('data-index="2"'));
    expect(pressed.slice(0, pressed.indexOf("</button>"))).toContain("animate-spin");
    expect(count(html, "animate-spin")).toBe(1);
  });

  it("Other… opens the text box: labelled, capped at 2000, Send answer disabled while empty", () => {
    const html = renderView({ otherOpen: true, draft: "" });
    expect(html).not.toContain('data-testid="question-option"');
    expect(html).toMatch(/<textarea[^>]*aria-label="Your answer"/);
    expect(html).toMatch(/<textarea[^>]*data-testid="question-other-input"/);
    expect(html).toMatch(/<textarea[^>]*maxLength="2000"/);
    expect(tagOf(html, "question-other-send")).toContain('disabled=""');
    expect(textOf(html)).toContain("Cancel");
    expect(textOf(html)).toContain("Send answer");
    expect(textOf(html)).not.toContain("/2000");
  });

  it("the typed text stays in the box, Send answer is enabled, the counter shows from 1800", () => {
    const typed = "x".repeat(1800);
    const html = renderView({ otherOpen: true, draft: typed });
    expect(html).toContain(typed);
    expect(tagOf(html, "question-other-send")).toMatch(/^<button/);
    expect(tagOf(html, "question-other-send")).not.toContain('disabled=""');
    expect(textOf(html)).toContain("1800/2000");
    expect(textOf(renderView({ otherOpen: true, draft: "x".repeat(1799) }))).not.toContain("/2000");
  });

  it("a lost race shows Already answered in place of the options, in the card's status region", () => {
    const html = renderView({ already: true });
    expect(html).toMatch(/data-testid="question-already"/);
    expect(textOf(html)).toContain("Already answered");
    expect(html).not.toContain('data-testid="question-option"');
    const region = html.slice(html.indexOf('role="status"'));
    expect(region).toContain("question-already");
  });
});

describe("questionErrorText (UI-SPEC § 5.4)", () => {
  it("maps each refusal to its words", () => {
    expect(questionErrorText(new ApiRequestError(409, "question_already_answered", "x"), "Sam Lee")).toBe(
      "already",
    );
    expect(questionErrorText(new ApiRequestError(409, "question_expired", "x"), "Sam Lee")).toBe(
      "This question expired.",
    );
    expect(questionErrorText(new ApiRequestError(403, "not_asked", "x"), "Sam Lee")).toBe(
      "Only Sam Lee can answer this.",
    );
    expect(questionErrorText(new ApiRequestError(0, "network_error", "x"), "Sam Lee")).toBe(
      "You're offline. Try again when you're back online.",
    );
    expect(questionErrorText(new ApiRequestError(500, "internal", "x"), "Sam Lee")).toBe(
      "Couldn't send your answer. Try again.",
    );
    expect(questionErrorText(new Error("boom"), "Sam Lee")).toBe("Couldn't send your answer. Try again.");
  });
});

describe("questionExpiresText and questionPillOf", () => {
  it("days, then hours, then minutes", () => {
    expect(questionExpiresText(at(7 * DAY), NOW)).toBe("Expires in 7 days");
    expect(questionExpiresText(at(1.2 * DAY), NOW)).toBe("Expires in 1 day");
    expect(questionExpiresText(at(5 * 3_600_000), NOW)).toBe("Expires in 5 h");
    expect(questionExpiresText(at(12 * 60_000), NOW)).toBe("Expires in 12 min");
  });

  it("Waiting for you, Waiting, Answered and Expired", () => {
    expect(questionPillOf(view(), true, NOW)).toEqual({ status: "pending", label: "Waiting for you" });
    expect(questionPillOf(view({ canAnswer: false }), false, NOW)).toEqual({
      status: "pending",
      label: "Waiting",
    });
    expect(questionPillOf(answered(), true, NOW)).toEqual({ status: "succeeded", label: "Answered" });
    expect(questionPillOf(view({ state: "expired", canAnswer: false }), true, NOW)).toEqual({
      status: "info",
      label: "Expired",
    });
    expect(questionPillOf(view({ expiresAt: at(-1) }), true, NOW).label).toBe("Expired");
  });
});
