import type { Attachment } from "@ocw/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type QueueItem, withReadyAttachment } from "@/components/chat/attachments/attachment-tray";
import { api } from "@/lib/api";
import { handOffAttachment, takeHandoff, useHandoffStore } from "./composer-handoff";

/**
 * The composer handoff (07.25-12, D-22, UI-SPEC § 11.8): Send to a chat leaves a server copy for one conversation; that
 * conversation's composer takes it into its tray once, as an uploaded file, and nothing is posted until the person
 * presses Send. Pure store and tray helper tests (the composer's effect is the e2e's, `file-actions.spec`).
 */

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});

const C = "5d1c3b2a-1f0e-4d9c-8b7a-6f5e4d3c2b1a";
const D = "6e2d4c3b-2a1f-4e0d-9c8b-7a6f5e4d3c2b";

function attachment(id: string, over: Partial<Attachment> = {}): Attachment {
  return {
    id,
    conversationId: C,
    messageId: null,
    filename: "contract.pdf",
    contentType: "application/pdf",
    size: 48_213,
    status: "ready",
    isImage: false,
    width: null,
    height: null,
    previewUrl: null,
    largeUrl: null,
    downloadUrl: `/api/v1/attachments/${id}/download`,
    createdAt: "2026-12-10T10:00:00.000Z",
    ...over,
  };
}

const A = attachment("a1a1a1a1-0000-4000-8000-000000000001");
const B = attachment("b2b2b2b2-0000-4000-8000-000000000002");
const readyIds = (items: readonly QueueItem[]) =>
  items.flatMap((i) => (i.status === "ready" && i.attachment ? [i.attachment.id] : []));

afterEach(() => {
  useHandoffStore.setState({ pending: {} });
  vi.mocked(api.post).mockReset();
});

describe("handOffAttachment / takeHandoff", () => {
  it("a handed-off attachment appears once in that conversation's tray and is not sent until Send", () => {
    handOffAttachment(C, A);
    handOffAttachment(C, A);
    expect(useHandoffStore.getState().pending[C]).toHaveLength(1);
    expect(takeHandoff(D)).toEqual([]);
    const taken = takeHandoff(C);
    expect(taken).toEqual([A]);
    expect(takeHandoff(C)).toEqual([]);

    const first = withReadyAttachment([], A, 10, C);
    expect(first.dropped).toBe(false);
    expect(first.items).toHaveLength(1);
    expect(first.items[0]).toMatchObject({
      status: "ready",
      progress: 1,
      retryable: false,
      thumbUrl: null,
      error: null,
      attachment: A,
      name: "contract.pdf",
      size: 48_213,
      contentType: "application/pdf",
    });
    // A zero-byte placeholder named like the attachment: never uploaded.
    expect(first.items[0]?.file.size).toBe(0);
    expect(first.items[0]?.file.name).toBe("contract.pdf");

    const again = withReadyAttachment(first.items, A, 10, C);
    expect(again.items).toBe(first.items);
    expect(readyIds(again.items)).toEqual([A.id]);

    // Nothing was posted by the handoff, the take or the tray: sending stays the person's Send.
    expect(api.post).not.toHaveBeenCalled();
  });

  it("compares conversation ids case-insensitively; another conversation's attachment is ignored", () => {
    handOffAttachment(C.toUpperCase(), A);
    expect(takeHandoff(C)).toEqual([A]);
    handOffAttachment(C, B);
    expect(takeHandoff(C.toUpperCase())).toEqual([B]);

    expect(withReadyAttachment([], A, 10, C.toUpperCase()).items).toHaveLength(1);
    const elsewhere = withReadyAttachment([], attachment(B.id, { conversationId: D }), 10, C);
    expect(elsewhere.items).toEqual([]);
    expect(elsewhere.dropped).toBe(false);
    // A copy that isn't ready (still being made, or failed) never joins the tray.
    expect(withReadyAttachment([], attachment(B.id, { status: "pending" }), 10, C).items).toEqual([]);
  });

  it("with the tray full, adds nothing and reports it as dropped", () => {
    let items: QueueItem[] = [];
    for (let i = 0; i < 3; i++) {
      items = withReadyAttachment(items, attachment(`c3c3c3c3-0000-4000-8000-00000000000${i}`), 3, C).items;
    }
    expect(items).toHaveLength(3);
    const full = withReadyAttachment(items, A, 3, C);
    expect(full.dropped).toBe(true);
    expect(full.items).toBe(items);
  });
});
