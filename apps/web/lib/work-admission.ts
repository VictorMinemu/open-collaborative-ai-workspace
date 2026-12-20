import {
  Id,
  type MeResponse,
  Ok,
  WorkAdmissionStatus,
  WorkLaunchStatus,
  type WorkSessionDraft,
} from "@ocw/contracts";
import { api } from "./api";
import { getRuntimeConfig } from "./config";

const prefix = "ocw.workZone.admission.";

export function admissionScope(me: MeResponse) {
  return JSON.stringify([getRuntimeConfig().apiUrl, me.organization.id, me.user.id]);
}

function storage(): Storage | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.sessionStorage;
  } catch {
    return undefined;
  }
}

/** Only this tab's opaque operation handle survives reload. Never keep the input or an auth session ID. */
export function clearAdmissions(keepScope?: string) {
  const tab = storage();
  if (!tab) return;
  try {
    for (let i = tab.length - 1; i >= 0; i--) {
      const key = tab.key(i);
      if (key?.startsWith(prefix) && key !== prefix + keepScope) tab.removeItem(key);
    }
  } catch {
    // Storage can be disabled independently of the current in-memory workflow.
  }
}

export function unresolved(state: WorkSessionDraft["state"]) {
  return state === "pending" || state === "accepted" || state === "promoting";
}

/** One launch intent. A read never repeats the POST, even after a lost response. */
export class WorkLaunch {
  private receipt?: WorkSessionDraft;
  private finished = false;
  private stored = false;

  /** A reviewed retry is deliberate and belongs only to this still-active operation. */
  canRetry(operationId: string) {
    return (
      !this.finished &&
      operationId === this.operationId &&
      (!this.stored || WorkLaunch.saved(this.key) === operationId)
    );
  }

  get settled() {
    return this.finished;
  }

  private constructor(
    private readonly key: string,
    readonly operationId: string,
  ) {}

  static begin(scope: string, reviewedOperation?: string) {
    const key = prefix + scope;
    const operationId = reviewedOperation === undefined ? crypto.randomUUID() : Id.parse(reviewedOperation);
    if (reviewedOperation === undefined) clearAdmissions();
    else {
      const saved = WorkLaunch.saved(key);
      if (saved) throw new Error("Check your earlier request in Work Zone first.");
    }
    const launch = new WorkLaunch(key, operationId);
    try {
      const tab = storage();
      tab?.setItem(launch.key, launch.operationId);
      launch.stored = !!tab;
    } catch {
      // Keep the operation in this dialog if tab storage is unavailable.
    }
    return launch;
  }

  static resume(scope: string) {
    clearAdmissions(scope);
    const key = prefix + scope;
    const id = WorkLaunch.saved(key);
    if (!id) return null;
    const launch = new WorkLaunch(key, id);
    launch.stored = true;
    return launch;
  }

  private static saved(key: string) {
    try {
      const id = Id.safeParse(storage()?.getItem(key));
      if (id.success) return id.data;
      storage()?.removeItem(key);
    } catch {
      return null;
    }
    return null;
  }

  forget() {
    this.finished = true;
    try {
      const tab = storage();
      if (tab?.getItem(this.key) === this.operationId) tab.removeItem(this.key);
    } catch {
      // A late response must never clear the next intent.
    }
  }

  track(receipt: WorkSessionDraft) {
    const previous = this.receipt;
    if (
      previous &&
      (previous.requestId !== receipt.requestId ||
        previous.sessionId !== receipt.sessionId ||
        previous.expiresAt !== receipt.expiresAt ||
        previous.revision > receipt.revision ||
        (previous.revision === receipt.revision &&
          previous.state !== receipt.state &&
          receipt.state !== "expired"))
    ) {
      throw new Error("This request changed. Check again.");
    }
    this.receipt = receipt;
    if (!unresolved(receipt.state) && receipt.state !== "activated") this.forget();
  }

  async status(signal: AbortSignal) {
    if (!this.canRetry(this.operationId)) throw new Error("This workspace changed.");
    const key = this.receipt?.requestId ?? `by-operation/${this.operationId}`;
    const schema = this.receipt ? WorkAdmissionStatus : WorkLaunchStatus;
    const result = schema.parse(
      await api.get<WorkLaunchStatus>(`/api/v1/work-admissions/${key}`, { signal, schema }),
    );
    signal.throwIfAborted();
    if (!this.canRetry(this.operationId)) throw new Error("This workspace changed.");
    if ("operationId" in result) {
      if (this.receipt || result.operationId !== this.operationId)
        throw new Error("This request changed. Check again.");
    } else this.track(result);
    if (result.state === "activated") this.forget();
    return result;
  }

  async withdraw(expectedRevision: number) {
    const receipt = this.receipt;
    if (receipt?.state !== "pending" || receipt.revision !== expectedRevision) {
      throw new Error("This request changed. Check again.");
    }
    await api.del(`/api/v1/work-admissions/${receipt.requestId}`, { body: { expectedRevision }, schema: Ok });
    this.forget();
  }
}
