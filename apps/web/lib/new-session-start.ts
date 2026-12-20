import {
  type CreatePromptRequest,
  type CreateWorkSessionRequest,
  CreateWorkSessionResult,
  StartFromReview,
  WorkPrompt,
  type WorkSession,
  WorkSessionDetail,
  type WorkSessionDraft,
} from "@ocw/contracts";
import { api, errorMessage, isApiError } from "./api";
import { type FirstPromptDraft, handOverFirstPrompt } from "./first-prompt-draft";
import { uploadAttachment } from "./upload";

/**
 * Phase 07.22 (D-10, UI-SPEC R2): Start of the New session dialog. A first prompt with files has no conversation to
 * upload into before the session exists, so Start creates the session WITHOUT the prompt, uploads each file into the
 * session's own conversation (the API decides each upload as for any attachment) and then queues the prompt with the
 * attachment ids — ADR-0045's prompt-files path, no API change. Without files it stays today's single create request
 * carrying the prompt.
 *
 * Nothing typed or attached is lost: a create failure throws (the dialog keeps its state); an upload or prompt failure
 * after the session exists hands the text and every file to the session composer (`first-prompt-draft`) and reports
 * `restored: true`, so the dialog navigates to the session anyway.
 */

export interface NewSessionStartDeps {
  create(
    request: CreateWorkSessionRequest,
  ): Promise<Pick<WorkSession, "id" | "conversationId"> | WorkSessionDraft>;
  upload(conversationId: string, file: File): Promise<{ id: string }>;
  prompt(sessionId: string, request: CreatePromptRequest): Promise<unknown>;
  /** Defaults to the draft store the session composer reads. */
  handOver?(draft: FirstPromptDraft & { sessionId: string }): void;
}

export interface NewSessionStartInput {
  /** A normal start uses `body`. A confirmed chat launch supplies its own prompt and accepts no edits. */
  request: CreateWorkSessionRequest;
  body: string;
  files: readonly File[];
  /** The footer status while files upload (UI-SPEC § 1.7, status 6). */
  onProgress?: (text: string) => void;
}

export type NewSessionStartResult =
  | { pending: WorkSessionDraft; restored: false }
  | {
      sessionId: string;
      /** True when the first prompt and its files were handed back to the session composer instead of sent. */
      restored: boolean;
    };

/** UI-SPEC § 1.7 status 6. */
export const uploadingText = (n: number): string => `Uploading ${n} ${n === 1 ? "file" : "files"}…`;

/** The REST calls behind Start; the dialog may pass its own `create` (e.g. a mutation that refreshes the lists). */
export const newSessionStartApi: NewSessionStartDeps = {
  create: (request) => api.post("/api/v1/work-sessions", { body: request, schema: CreateWorkSessionResult }),
  upload: (conversationId, file) => uploadAttachment(conversationId, file, () => {}).promise,
  async prompt(sessionId, request) {
    const path = `/api/v1/work-sessions/${sessionId}`;
    try {
      return await api.post(`${path}/prompts`, { body: request, schema: WorkPrompt });
    } catch (err) {
      // A lost reply can follow a committed write. Never replay the upload or infer acceptance from text.
      const id = request.operationId;
      if (id && isApiError(err) && (err.isNetwork || err.status >= 500 || err.code === "invalid_response")) {
        const detail = await api.get(path, { schema: WorkSessionDetail }).catch(() => null);
        if (detail?.session.id === sessionId) {
          const accepted = detail.prompts.find((p) => p.workSessionId === sessionId && p.operationId === id);
          if (accepted) return accepted;
        }
      }
      throw err;
    }
  },
};

function startRequest(
  request: CreateWorkSessionRequest,
  text: string,
  hasFiles: boolean,
): CreateWorkSessionRequest {
  // A reviewed chat launch already binds its text, destination and audience to the operation.
  if (request.origin !== undefined) {
    const reviewed = StartFromReview.safeParse(request);
    if (text || hasFiles || !reviewed.success) throw new Error("Review the session again before starting");
    return reviewed.data;
  }
  const { prompt: _replaced, ...base } = request;
  if (hasFiles && !text) throw new Error("Write a message to send with the files");
  return !hasFiles && text ? { ...base, prompt: text } : base;
}

export async function startNewSession(
  { request, body, files, onProgress }: NewSessionStartInput,
  deps: NewSessionStartDeps = newSessionStartApi,
): Promise<NewSessionStartResult> {
  const text = body.trim();
  const session = await deps.create(startRequest(request, text, files.length > 0));
  if ("requestId" in session) return { pending: session, restored: false };
  if (!files.length) return { sessionId: session.id, restored: false };
  const handOver = deps.handOver ?? handOverFirstPrompt;
  try {
    onProgress?.(uploadingText(files.length));
    const attachmentIds: string[] = [];
    // One at a time: a failure stops before the remaining files are uploaded for nothing.
    for (const file of files) attachmentIds.push((await deps.upload(session.conversationId, file)).id);
    // This is a new operation after admission. The upload and the session launch have separate receipts.
    await deps.prompt(session.id, { operationId: crypto.randomUUID(), body: text, attachmentIds });
    return { sessionId: session.id, restored: false };
  } catch (err) {
    handOver({ sessionId: session.id, body: text, files: [...files], reason: errorMessage(err) });
    return { sessionId: session.id, restored: true };
  }
}
