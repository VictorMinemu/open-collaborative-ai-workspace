import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  PHOTO_UNAVAILABLE_LINE,
  problemAnswer,
  RECEIPT_NOTE_MAX,
  ReceiptProblemDialogView,
  type ReceiptProblemDialogViewProps,
  receiptProblemTitle,
} from "./receipt-dialog";

/** 07.21-15 (D-04, D-24, PD-10, PD-14): There is a problem: an optional note and, if wanted, a photo of the receipt. */

const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

const noop = () => {};
const base = (p: Partial<ReceiptProblemDialogViewProps> = {}): ReceiptProblemDialogViewProps => ({
  period: "2032-01",
  amountText: "1,180.00 USD",
  note: "",
  onNote: noop,
  photoAvailable: true,
  photo: null,
  onPhoto: noop,
  onRemovePhoto: noop,
  sending: false,
  error: null,
  onSend: noop,
  onCancel: noop,
  ...p,
});
const render = (p: Partial<ReceiptProblemDialogViewProps> = {}) =>
  renderToStaticMarkup(<ReceiptProblemDialogView {...base(p)} />);
/** The `disabled` attribute (not the `disabled:` utility classes). */
const isDisabled = (tag: string) => /\sdisabled(=""|\s|>)/.test(tag);
const sendButton = (html: string) => /<button[^>]*type="submit"[^>]*>/.exec(html)?.[0] ?? "";

describe("ReceiptProblemDialogView", () => {
  it("titles the payment in words", () => {
    expect(receiptProblemTitle("2032-01")).toBe("There is a problem with the January 2032 payment");
  });

  it("offers a labelled optional note with a 500-character counter, an image-only photo input, Cancel and Send", () => {
    const html = render({ note: "Only part arrived" });
    const t = text(html);
    expect(t).toContain("January 2032");
    expect(t).toContain("1,180.00 USD");
    const textarea = /<textarea[^>]*>/.exec(html)?.[0] ?? "";
    const noteId = /id="([^"]+)"/.exec(textarea)?.[1];
    expect(html).toMatch(
      new RegExp(`<label[^>]*for="${noteId}"[^>]*>What happened\\? \\(optional\\)</label>`),
    );
    expect(textarea).toContain(`maxLength="${RECEIPT_NOTE_MAX}"`);
    expect(RECEIPT_NOTE_MAX).toBe(500);
    expect(t).toContain("17 of 500 characters");
    const describedBy = /aria-describedby="([^"]+)"/.exec(textarea)?.[1] ?? "";
    expect(describedBy.split(" ").some((id) => html.includes(`id="${id}"`))).toBe(true);

    const file = /<input[^>]*type="file"[^>]*>/.exec(html)?.[0] ?? "";
    expect(file).toContain('accept="image/*"');
    const fileId = /id="([^"]+)"/.exec(file)?.[1];
    expect(html).toMatch(
      new RegExp(`<label[^>]*for="${fileId}"[^>]*>Add a photo of the receipt \\(optional\\)</label>`),
    );
    expect(t).toContain("Cancel");
    expect(sendButton(html)).toContain("h-11");
    expect(isDisabled(sendButton(html))).toBe(false);
    expect(t).toContain("Send");
  });

  it("without the HR agent's chat, the photo input is replaced by a plain sentence", () => {
    const html = render({ photoAvailable: false });
    expect(html).not.toContain('type="file"');
    expect(text(html)).toContain(PHOTO_UNAVAILABLE_LINE);
    expect(PHOTO_UNAVAILABLE_LINE).toBe(
      "Photos can be added when the HR agent's chat is available. Describe it instead.",
    );
  });

  it("an upload in progress disables Send and shows its progress", () => {
    const html = render({ photo: { name: "transfer.png", progress: 0.4, attachmentId: null } });
    expect(isDisabled(sendButton(html))).toBe(true);
    expect(html).toMatch(/role="progressbar"[^>]*aria-valuenow="40"/);
    expect(text(html)).toContain("transfer.png");
    expect(text(html)).toContain("Uploading 40%");
  });

  it("an uploaded photo can be removed and Send is enabled again", () => {
    const html = render({ photo: { name: "transfer.png", progress: 1, attachmentId: "a" } });
    expect(isDisabled(sendButton(html))).toBe(false);
    expect(text(html)).toContain("Remove photo");
  });

  it("shows a refusal (409 already_received) without closing", () => {
    const html = render({ error: "This payment was already confirmed." });
    expect(html).toMatch(/role="alert"[^>]*>This payment was already confirmed\./);
    expect(html).toContain("<form");
  });
});

describe("problemAnswer", () => {
  it("sends only what was given: a trimmed note and the uploaded photo's id", () => {
    expect(problemAnswer("", null)).toEqual({ outcome: "problem" });
    expect(problemAnswer("  Only part arrived  ", null)).toEqual({
      outcome: "problem",
      note: "Only part arrived",
    });
    expect(problemAnswer("   ", "att")).toEqual({ outcome: "problem", attachmentId: "att" });
  });
});
