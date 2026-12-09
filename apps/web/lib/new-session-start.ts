import {
  type CreatePromptRequest,
  type CreateWorkSessionRequest,
  WorkPrompt,
  WorkSession,
} from "@ocw/contracts";
import { api, errorMessage } from "./api";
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
  create(request: CreateWorkSessionRequest): Promise<{ id: string; conversationId: string }>;
  upload(conversationId: string, file: File): Promise<{ id: string }>;
  prompt(sessionId: string, request: CreatePromptRequest): Promise<unknown>;
  /** Defaults to the draft store the session composer reads. */
  handOver?(draft: FirstPromptDraft & { sessionId: string }): void;
}

export interface NewSessionStartInput {
  /** Built by the dialog; any `prompt` in it is replaced by `body`. */
  request: CreateWorkSessionRequest;
  body: string;
  files: readonly File[];
  /** The footer status while files upload (UI-SPEC § 1.7, status 6). */
  onProgress?: (text: string) => void;
}

export interface NewSessionStartResult {
  sessionId: string;
  /** True when the first prompt and its files were handed back to the session composer instead of sent. */
  restored: boolean;
}

/** UI-SPEC § 1.7 status 6. */
export const uploadingText = (n: number): string => `Uploading ${n} ${n === 1 ? "file" : "files"}…`;

/** The REST calls behind Start; the dialog may pass its own `create` (e.g. a mutation that refreshes the lists). */
export const newSessionStartApi: NewSessionStartDeps = {
  create: (request) => api.post("/api/v1/work-sessions", { body: request, schema: WorkSession }),
  upload: (conversationId, file) => uploadAttachment(conversationId, file, () => {}).promise,
  prompt: (sessionId, request) =>
    api.post(`/api/v1/work-sessions/${sessionId}/prompts`, { body: request, schema: WorkPrompt }),
};

export async function startNewSession(
  { request, body, files, onProgress }: NewSessionStartInput,
  deps: NewSessionStartDeps = newSessionStartApi,
): Promise<NewSessionStartResult> {
  const text = body.trim();
  const { prompt: _replaced, ...base } = request;

  if (files.length === 0) {
    const session = await deps.create(text ? { ...base, prompt: text } : base);
    return { sessionId: session.id, restored: false };
  }
  // `CreatePromptRequest.body` is required even with files (P-06); refuse before anything exists.
  if (!text) throw new Error("Write a message to send with the files");

  const session = await deps.create(base);
  const handOver = deps.handOver ?? handOverFirstPrompt;
  try {
    onProgress?.(uploadingText(files.length));
    const attachmentIds: string[] = [];
    // One at a time: a failure stops before the remaining files are uploaded for nothing.
    for (const file of files) attachmentIds.push((await deps.upload(session.conversationId, file)).id);
    await deps.prompt(session.id, { body: text, attachmentIds });
    return { sessionId: session.id, restored: false };
  } catch (err) {
    handOver({ sessionId: session.id, body: text, files: [...files], reason: errorMessage(err) });
    return { sessionId: session.id, restored: true };
  }
}
