import type { WorkPrompt, WorkSession } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { EventStream } from "./event-stream";

vi.mock("@/lib/config", () => ({ useRuntimeConfig: () => ({ apiUrl: "" }) }));
vi.mock("@/lib/queries", () => ({ useMembers: () => ({ data: { members: [] } }) }));
vi.mock("./queued-bubbles", () => ({ QueuedBubbles: () => null }));
vi.mock("./markdown", () => ({ Markdown: ({ text }: { text: string }) => <p>{text}</p> }));

it("renders a delivered Word file below the answer with its authenticated download URL", () => {
  const at = "2026-12-15T10:00:00.000Z";
  const session = { id: "s", runtime: "claude-code", status: "idle" } as WorkSession;
  const prompt: WorkPrompt = {
    workSessionId: session.id,
    authorUserId: "user",
    originDeviceId: null,
    position: 1,
    createdAt: at,
    dispatchedAt: at,
    completedAt: at,
    proposedBy: null,
    id: "prompt",
    body: "Send the report",
    status: "completed",
    authorName: "Ada",
    attachments: [],
    results: [
      {
        id: "doc",
        conversationId: "conversation",
        messageId: null,
        status: "ready",
        isImage: false,
        width: null,
        height: null,
        previewUrl: null,
        largeUrl: null,
        createdAt: at,
        filename: "Informe.docx",
        contentType: "application/octet-stream",
        size: 2048,
        downloadUrl: "/api/v1/attachments/doc/download",
      },
    ],
  };
  const html = renderToStaticMarkup(
    <EventStream
      history={{
        viewer: null,
        pending: false,
        error: false,
        data: undefined,
        load: () => {},
        close: () => {},
      }}
      activityButton={null}
      mode="normal"
      onModeChange={() => undefined}
      session={session}
      state={{
        session,
        prompts: [prompt],
        approvals: [],
        streaming: {},
        changes: null,
        lastSeq: 3,
        events: [
          { at, seq: 1, event: { type: "prompt.started", promptId: prompt.id } },
          { at, seq: 2, event: { type: "assistant.message", messageId: "m", text: "Here is the report" } },
          {
            at,
            seq: 3,
            event: {
              type: "prompt.completed",
              promptId: prompt.id,
              usage: { inputTokens: 1, outputTokens: 2 },
            },
          },
        ],
      }}
    />,
  );
  expect(html).toContain("Here is the report");
  expect(html).toContain('aria-label="Download Informe.docx"');
  expect(html.indexOf("Here is the report")).toBeLessThan(
    html.indexOf('href="/api/v1/attachments/doc/download"'),
  );
});
