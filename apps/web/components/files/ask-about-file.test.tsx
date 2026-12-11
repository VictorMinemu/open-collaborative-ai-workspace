import type { FileRef, Message } from "@ocw/contracts";
import { QueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { agentChatPath } from "@/components/agent/model";
import { ApiRequestError } from "@/lib/api";
import { askErrorText, askFileRef, sendQuestion } from "@/lib/ask-queries";
import type { FileItem } from "@/lib/file-actions";
import type { FileSource } from "@/lib/file-source";
import { memoryKeys } from "@/lib/memory-queries";
import {
  AskAboutFile,
  AskAboutFileView,
  type AskState,
  askReducer,
  askTargetLine,
  INITIAL_ASK_STATE,
  submitQuestion,
} from "./ask-about-file";

/**
 * Ask about this file (07.25-24, D-19, D-20, D-30, D-41, UI-SPEC § 9.1-9.3). The pure parts (the target line, the
 * reducer, the send body, the error words, the send path) are run directly; the composer is rendered to static markup
 * per state (the web project has no DOM). Typing, real focus and the dock pin are the hosts' e2e (plans 30-33).
 */

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children?: ReactNode } & Record<string, unknown>) =>
    createElement("a", { href, ...rest }, children),
}));

const NOVA = "0199a000-0000-7000-8000-00000000a001";
const CHAT = "0199a000-0000-7000-8000-00000000c001";
const NEW_CHAT = "0199a000-0000-7000-8000-00000000c002";
const SAVED = "0199a000-0000-7000-8000-00000000f001";

const chatTarget = { kind: "chat", conversationId: CHAT, title: "Supplier contract" } as const;
const newTarget = { kind: "new", agentId: NOVA } as const;

const item: FileItem = {
  locator: { root: "saved", agentId: NOVA, ref: SAVED },
  name: "contract-v2.pdf",
  size: 2048,
  contentType: "application/pdf",
  viewerKind: "pdf",
  version: 1,
  location: ["Uploads", "Saved"],
  editable: false,
  canChange: true,
  readOnly: false,
  agent: { id: NOVA, name: "Nova", personal: true, enabled: true },
};

const source: FileSource = {
  item,
  readText: () => Promise.reject(new Error("never read")),
  readBytes: () => Promise.reject(new Error("never read")),
};

function view(state: AskState, over: Partial<Parameters<typeof AskAboutFileView>[0]> = {}): string {
  return renderToStaticMarkup(
    <AskAboutFileView
      id="ask"
      agentId={NOVA}
      agentName="Nova"
      fileName="contract-v2.pdf"
      target={newTarget}
      state={state}
      {...over}
    />,
  );
}

/** The opening tag of the element carrying `data-testid`. */
function tagOf(html: string, testId: string): string {
  const at = html.indexOf(`data-testid="${testId}"`);
  if (at < 0) return "";
  const start = html.lastIndexOf("<", at);
  return html.slice(start, html.indexOf(">", at) + 1);
}

/** The text inside the element carrying `data-testid` (tags stripped). */
function textOf(html: string, testId: string): string {
  const tag = tagOf(html, testId);
  if (!tag) return "";
  const name = /^<([a-z0-9]+)/.exec(tag)?.[1] ?? "";
  const from = html.indexOf(tag) + tag.length;
  const end = html.indexOf(`</${name}>`, from);
  return html
    .slice(from, end)
    .replace(/<[^>]+>/g, "")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'");
}

describe("the target line reads Asks in: «chat» or a new chat with <agent>", () => {
  it("names the chat or the new chat", () => {
    expect(askTargetLine(chatTarget, "Nova")).toBe("Asks in: «Supplier contract»");
    expect(askTargetLine(newTarget, "Nova")).toBe("Asks in: a new chat with Nova");
  });

  it("renders the line, the labelled field and a disabled Send while empty", () => {
    const html = view(INITIAL_ASK_STATE, { target: chatTarget });
    const target = tagOf(html, "ask-target");
    expect(target).toContain('id="ask-target"');
    expect(textOf(html, "ask-target")).toBe("Asks in: «Supplier contract»");
    const input = tagOf(html, "ask-input");
    expect(input).toMatch(/^<textarea/);
    expect(input).toContain('aria-describedby="ask-target"');
    expect(input).toContain('placeholder="Ask Nova about contract-v2.pdf"');
    expect(input).toContain('aria-label="Ask Nova about contract-v2.pdf"');
    expect(input).toContain('rows="1"');
    const send = tagOf(html, "ask-send");
    expect(send).toContain('aria-label="Send question"');
    expect(send).toContain("disabled");
    // N1: one file, one question; no attach, mention or dictation here.
    expect(html).not.toContain("Attach files");
    expect(html).not.toContain("Mention someone");
    expect(html).not.toMatch(/[Dd]ictat/);
  });

  it("middle-ellipsizes a long name in the placeholder at 28, never in the label", () => {
    const html = view(INITIAL_ASK_STATE, { fileName: "quarterly-financial-report-final-v2.pdf" });
    const input = tagOf(html, "ask-input");
    expect(input).toContain('placeholder="Ask Nova about quarterly-financial-r…v2.pdf"');
    expect(input).toContain('aria-label="Ask Nova about quarterly-financial-report-final-v2.pdf"');
  });

  it("enables Send once there is text, and shows the spinner read-only while sending", () => {
    const typed = view({ ...INITIAL_ASK_STATE, text: "What changed in clause 4?" });
    expect(tagOf(typed, "ask-send")).not.toContain("disabled");
    const sending = view({ ...INITIAL_ASK_STATE, text: "What changed in clause 4?", phase: "sending" });
    expect(tagOf(sending, "ask-input")).toContain("readOnly");
    expect(tagOf(sending, "ask-send")).toContain("disabled");
    expect(sending).toContain("animate-spin");
    expect(textOf(sending, "ask-target")).toBe("Asks in: a new chat with Nova");
  });
});

describe("send posts the question with the fileRef", () => {
  const fileRef: FileRef = { root: "saved", savedFileId: SAVED };
  const fixed = { newId: () => "client-1", timeZone: () => undefined };

  it("posts to the chat with body, fileRef, no mentions and a clientMessageId, and nothing else", async () => {
    const post = vi.fn(async (_path: string, _body: unknown) => ({ conversationId: CHAT }) as Message);
    const createChat = vi.fn();
    const out = await sendQuestion(
      { post, createChat, ...fixed },
      { target: chatTarget, fileRef, body: "What changed in clause 4?" },
    );
    expect(out).toEqual({ conversationId: CHAT, title: "Supplier contract" });
    expect(createChat).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0]?.[0]).toBe(`/api/v1/conversations/${CHAT}/messages`);
    // Exactly these keys: never attachment ids, never the file's bytes or text (D-19).
    expect(post.mock.calls[0]?.[1]).toEqual({
      body: "What changed in clause 4?",
      fileRef,
      mentions: [],
      clientMessageId: "client-1",
    });
  });

  it("creates a new agent chat with the question and the fileRef, and returns its id and title", async () => {
    const post = vi.fn();
    const createChat = vi.fn(async () => ({
      chat: { id: NEW_CHAT, title: "Clause 4 changes" },
      message: { conversationId: NEW_CHAT } as Message,
    }));
    const out = await sendQuestion(
      { post, createChat, ...fixed },
      { target: newTarget, fileRef, body: "What changed in clause 4?" },
    );
    expect(out).toEqual({ conversationId: NEW_CHAT, title: "Clause 4 changes" });
    expect(post).not.toHaveBeenCalled();
    expect(createChat).toHaveBeenCalledWith(NOVA, {
      body: "What changed in clause 4?",
      fileRef,
      mentions: [],
      clientMessageId: "client-1",
    });
  });

  it("adds the browser time zone when it is a real zone", async () => {
    const post = vi.fn(async (_path: string, _body: unknown) => ({ conversationId: CHAT }) as Message);
    await sendQuestion(
      { post, createChat: vi.fn(), newId: () => "client-2", timeZone: () => "Europe/Madrid" },
      { target: chatTarget, fileRef, body: "Hi" },
    );
    expect(post.mock.calls[0]?.[1]).toMatchObject({ clientTimeZone: "Europe/Madrid" });
  });
});

describe("askFileRef names the file by root and stable ids", () => {
  const SCOPE = "0199a000-0000-7000-8000-00000000d001";
  const MEMFILE = "0199a000-0000-7000-8000-00000000e001";
  const ATT = "0199a000-0000-7000-8000-00000000b001";
  const at = (locator: FileItem["locator"]): FileItem => ({ ...item, locator });

  it("maps attachment, saved and sandbox locators without a request", async () => {
    const qc = new QueryClient();
    expect(await askFileRef(at({ root: "attachment", agentId: NOVA, ref: ATT }), qc)).toEqual({
      root: "attachment",
      attachmentId: ATT,
    });
    expect(await askFileRef(item, qc)).toEqual({ root: "saved", savedFileId: SAVED });
    expect(await askFileRef(at({ root: "sandbox", agentId: NOVA, ref: "reports/q3.md" }), qc)).toEqual({
      root: "sandbox",
      agentId: NOVA,
      path: "reports/q3.md",
    });
  });

  it("resolves a memory file's id from the file the viewer already read", async () => {
    const qc = new QueryClient();
    qc.setQueryData(memoryKeys.file(SCOPE, "notes/plan.md"), {
      id: MEMFILE,
      scopeId: SCOPE,
      path: "notes/plan.md",
    });
    expect(
      await askFileRef(at({ root: "memory", agentId: NOVA, ref: `${SCOPE}/notes/plan.md` }), qc),
    ).toEqual({
      root: "memory",
      fileId: MEMFILE,
    });
  });

  it("refuses a malformed locator instead of sending a broken reference", async () => {
    const qc = new QueryClient();
    await expect(askFileRef(at({ root: "sandbox", agentId: null, ref: "a.md" }), qc)).rejects.toThrow();
    await expect(askFileRef(at({ root: "saved", agentId: NOVA, ref: "folder/" }), qc)).rejects.toThrow();
    await expect(askFileRef(at({ root: "memory", agentId: NOVA, ref: `${SCOPE}/` }), qc)).rejects.toThrow();
  });
});

describe("after sending: Sent to «chat» · Open chat", () => {
  it("goes idle → sending → sent and clears the field", () => {
    let s = askReducer(INITIAL_ASK_STATE, { type: "type", text: "What changed?" });
    expect(s).toMatchObject({ phase: "idle", text: "What changed?" });
    s = askReducer(s, { type: "send" });
    expect(s.phase).toBe("sending");
    // Read-only while sending: typing is ignored.
    expect(askReducer(s, { type: "type", text: "x" })).toBe(s);
    s = askReducer(s, { type: "sent", conversationId: NEW_CHAT, title: "Clause 4 changes" });
    expect(s).toEqual({
      phase: "sent",
      text: "",
      chat: { conversationId: NEW_CHAT, title: "Clause 4 changes" },
    });
  });

  it("never sends an empty or whitespace-only question", () => {
    expect(askReducer(INITIAL_ASK_STATE, { type: "send" })).toBe(INITIAL_ASK_STATE);
    const blank = askReducer(INITIAL_ASK_STATE, { type: "type", text: "   " });
    expect(askReducer(blank, { type: "send" })).toBe(blank);
  });

  const sent: AskState = {
    phase: "sent",
    text: "",
    chat: { conversationId: NEW_CHAT, title: "Clause 4 changes" },
  };

  it("shows Sent to «chat» with Open chat to the agent chat, the field empty", () => {
    const html = view(sent);
    expect(textOf(html, "ask-target")).toBe("Sent to «Clause 4 changes»");
    const open = tagOf(html, "ask-open-chat");
    expect(open).toContain(`href="${agentChatPath(NOVA, NEW_CHAT)}"`);
    expect(textOf(html, "ask-open-chat")).toBe("Open chat");
    expect(html).toMatch(/data-testid="ask-input"[^>]*><\/textarea>/);
  });

  it("typing again returns to the target line, which now names the created chat", () => {
    const typed = askReducer(sent, { type: "type", text: "And clause 5?" });
    expect(typed.phase).toBe("idle");
    const html = view(typed);
    expect(textOf(html, "ask-target")).toBe("Asks in: «Clause 4 changes»");
    expect(html).not.toContain('data-testid="ask-open-chat"');
  });

  it("keeps the target line in the sent state when the host pins the chat instead (showSent false)", () => {
    const html = view(sent, { showSent: false });
    expect(textOf(html, "ask-target")).toBe("Asks in: «Clause 4 changes»");
    expect(html).not.toContain('data-testid="ask-open-chat"');
  });
});

describe("onSent receives the conversation id (D-41 pin)", () => {
  it("calls onSent once after a successful send", async () => {
    const dispatch = vi.fn();
    const onSent = vi.fn();
    const toast = vi.fn();
    const send = vi.fn(async () => ({ conversationId: NEW_CHAT, title: "Clause 4 changes" }));
    const ok = await submitQuestion(
      { send, dispatch, onSent, toast, agentName: "Nova" },
      "  What changed?  ",
    );
    expect(ok).toBe(true);
    expect(send).toHaveBeenCalledWith("What changed?");
    expect(onSent).toHaveBeenCalledTimes(1);
    expect(onSent).toHaveBeenCalledWith(NEW_CHAT);
    expect(dispatch.mock.calls.map((c) => c[0])).toEqual([
      { type: "send" },
      { type: "sent", conversationId: NEW_CHAT, title: "Clause 4 changes" },
    ]);
    expect(toast).not.toHaveBeenCalled();
  });

  it("never calls onSent after a failure, keeps the text and toasts", async () => {
    const dispatch = vi.fn();
    const onSent = vi.fn();
    const toast = vi.fn();
    const send = vi.fn(async () => {
      throw new ApiRequestError(500, "internal", "boom");
    });
    const ok = await submitQuestion({ send, dispatch, onSent, toast, agentName: "Nova" }, "What changed?");
    expect(ok).toBe(false);
    expect(onSent).not.toHaveBeenCalled();
    expect(dispatch.mock.calls.map((c) => c[0])).toEqual([{ type: "send" }, { type: "failed" }]);
    expect(toast).toHaveBeenCalledWith("Couldn't send your question. Try again.");
  });

  it("an agent turned off meanwhile replaces the composer", async () => {
    const dispatch = vi.fn();
    const toast = vi.fn();
    const send = vi.fn(async () => {
      throw new ApiRequestError(400, "agent_disabled", "This bot is disabled");
    });
    await submitQuestion({ send, dispatch, toast, agentName: "Nova" }, "What changed?");
    expect(dispatch.mock.calls.map((c) => c[0])).toEqual([{ type: "send" }, { type: "off" }]);
    expect(toast).toHaveBeenCalledWith("Nova is turned off.");
  });
});

describe("no target → no composer", () => {
  it("renders nothing without a target", () => {
    expect(renderToStaticMarkup(<AskAboutFile source={source} target={null} />)).toBe("");
  });
});

describe("failures", () => {
  it("words each failure", () => {
    expect(askErrorText(new ApiRequestError(500, "internal", "boom"), "Nova")).toBe(
      "Couldn't send your question. Try again.",
    );
    expect(askErrorText(new ApiRequestError(0, "network", "Failed to fetch"), "Nova")).toBe(
      "You're offline. Try again when you're back online.",
    );
    expect(askErrorText(new ApiRequestError(400, "agent_disabled", "This bot is disabled"), "Nova")).toBe(
      "Nova is turned off.",
    );
    expect(askErrorText(new Error("anything"), "Nova")).toBe("Couldn't send your question. Try again.");
  });

  it("keeps the text on failure", () => {
    const sending: AskState = { ...INITIAL_ASK_STATE, text: "What changed?", phase: "sending" };
    expect(askReducer(sending, { type: "failed" })).toEqual({ ...sending, phase: "idle" });
  });

  it("the turned-off state replaces the composer with that 13 px muted line", () => {
    const off = askReducer(
      { ...INITIAL_ASK_STATE, text: "What changed?", phase: "sending" },
      { type: "off" },
    );
    expect(off.phase).toBe("off");
    const html = view(off);
    expect(html).toContain("Nova is turned off.");
    expect(html).toContain("text-[13px]");
    expect(html).toContain("text-muted-foreground");
    expect(html).not.toContain('data-testid="ask-input"');
    expect(html).not.toContain('data-testid="ask-send"');
    // Typing can't bring it back.
    expect(askReducer(off, { type: "type", text: "x" })).toBe(off);
  });
});
