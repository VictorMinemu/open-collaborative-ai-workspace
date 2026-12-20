import {
  StartFromReview,
  WorkLaunchReview,
  type WorkLaunchReviewRef,
  WorkLaunchReviewRequest,
  WorkLaunchSource,
} from "@ocw/contracts";
import { api } from "./api";

export type LaunchChoice = Pick<
  WorkLaunchReviewRequest,
  "projectId" | "deviceId" | "runtime" | "settings" | "task"
> & {
  hostId: string;
  viewerId: string;
  extraReaders: readonly string[];
  projectName: string;
  deviceName: string;
};

function assertMatchingReview(choice: LaunchChoice, body: WorkLaunchReviewRequest, answer: WorkLaunchReview) {
  const participants = new Set([...answer.readers, ...answer.omitted].map((p) => p.userId));
  if (
    participants.size !== answer.readers.length + answer.omitted.length ||
    answer.attribution.some(({ author }) => author.kind === "user" && !participants.has(author.userId)) ||
    Date.parse(answer.expiresAt) <= Date.now() ||
    answer.operationId !== body.operationId ||
    JSON.stringify(answer.source) !== JSON.stringify(body.source) ||
    answer.deviceId !== body.deviceId ||
    answer.projectId !== body.projectId ||
    answer.runtime !== body.runtime ||
    answer.settings.model !== body.settings.model ||
    answer.settings.permissionMode !== body.settings.permissionMode ||
    (body.settings.effort !== undefined && answer.settings.effort !== body.settings.effort) ||
    (body.settings.contextWindow !== undefined &&
      answer.settings.contextWindow !== body.settings.contextWindow) ||
    (body.settings.fastMode !== undefined && answer.settings.fastMode !== body.settings.fastMode) ||
    (body.summary !== undefined && answer.summary !== body.summary) ||
    answer.task !== body.task ||
    answer.readers.length !== body.readerIds.length ||
    answer.readers.some(
      (reader) =>
        !body.readerIds.includes(reader.userId) ||
        reader.creator !== (reader.userId === choice.viewerId) ||
        reader.host !== (reader.userId === choice.hostId),
    )
  )
    throw new Error("The review changed or expired. Review the session again.");
}

interface Attempt {
  key: string;
  body: WorkLaunchReviewRequest;
  response: WorkLaunchReview | null;
  snapshot: string | null;
  pending: Promise<WorkLaunchReview> | null;
  controller: AbortController;
}

/** Only the visible chooser owns these details. Never cache a proposal as server state. */
export class LaunchIntent {
  private attempt: Attempt | null = null;
  private readonly source: WorkLaunchSource;
  private previous: { key: string; deadline: number; ref: WorkLaunchReviewRef } | null = null;

  constructor(source: WorkLaunchSource) {
    this.source = WorkLaunchSource.parse(source);
  }

  /** Edits invalidate the answer immediately. Keep only its reference for the next revision. */
  edit() {
    this.attempt?.controller.abort();
    this.attempt = null;
  }

  discard() {
    this.edit();
    this.previous = null;
  }

  async review(choice: LaunchChoice, summary?: string) {
    const key = JSON.stringify(choice);
    if (this.previous && (this.previous.key !== key || this.previous.deadline <= Date.now())) this.discard();
    if (this.attempt && (this.attempt.key !== key || this.attempt.body.summary !== summary)) this.edit();
    if (!this.attempt) {
      const { projectId, deviceId, runtime, settings, task, viewerId, hostId, extraReaders } = choice;
      if (this.source.kind === "ai_chat" && settings.permissionMode === "fullAccess")
        throw new Error("Choose a different permission mode for AI chat.");
      const body = WorkLaunchReviewRequest.parse({
        source: this.source,
        operationId: crypto.randomUUID(),
        projectId,
        deviceId,
        runtime,
        settings,
        task,
        readerIds: [...new Set([viewerId, hostId, ...extraReaders])],
        ...(summary === undefined ? {} : { summary, previousReview: this.previous?.ref }),
      });
      this.attempt = {
        key,
        body,
        controller: new AbortController(),
        pending: null,
        response: null,
        snapshot: null,
      };
    }
    const current = this.attempt;
    if (current.response) return current.response;
    if (current.pending) return current.pending;
    current.pending = this.send(choice, current);
    try {
      return await current.pending;
    } finally {
      current.pending = null;
    }
  }

  private async send(choice: LaunchChoice, current: Attempt) {
    const {
      body,
      controller: { signal },
    } = current;
    const result = await api.post("/api/v1/work-sessions/launch-review", {
      body,
      schema: WorkLaunchReview,
      signal,
    });
    signal.throwIfAborted();
    const answer = WorkLaunchReview.parse(result);
    assertMatchingReview(choice, body, answer);
    const { reviewId, revision, fingerprint, operationId } = answer;
    this.previous = {
      key: current.key,
      deadline: Date.parse(answer.expiresAt),
      ref: { reviewId, revision, fingerprint, operationId },
    };
    current.snapshot = JSON.stringify(answer);
    current.response = answer;
    return answer;
  }

  confirm(choice: LaunchChoice, answer: WorkLaunchReview): StartFromReview {
    const current = this.attempt;
    if (
      !current ||
      current.key !== JSON.stringify(choice) ||
      current.response !== answer ||
      current.snapshot !== JSON.stringify(answer)
    )
      throw new Error("Review this session again.");
    assertMatchingReview(choice, current.body, answer);
    const { reviewId, operationId, revision, fingerprint } = answer;
    return StartFromReview.parse({
      operationId,
      origin: { reviewId, operationId, revision, fingerprint, confirmed: true },
    });
  }
}
