// Why a Work Zone start or prompt from this computer cannot get its local proof right now. Fixed sentences only:
// never an error text, a path or an identifier crosses to the renderer.

export const LOCAL_RUNTIME_SENTENCES = {
  restarting: "This computer's runtime is restarting. Try again in a moment.",
  stopped: "This computer's runtime is paused. Start it from the Tandem menu, then try again.",
  unavailable: "This computer's runtime is unavailable. Check its status in the Tandem menu, then try again.",
} as const;
export type LocalRuntimeReason = keyof typeof LOCAL_RUNTIME_SENTENCES;

/** Thrown by the main process's prompt-origin source when its supervised runtime is not running. */
export class LocalRuntimeUnavailable extends Error {
  constructor(readonly reason: LocalRuntimeReason) {
    super(LOCAL_RUNTIME_SENTENCES[reason]);
    this.name = "LocalRuntimeUnavailable";
  }
}

/** The workspace reply: the API's error shape, so the web app shows the sentence instead of "Request failed". */
export function localRuntimeReply(reason: LocalRuntimeReason) {
  return {
    status: 503,
    data: { error: { code: "local_runtime_unavailable", message: LOCAL_RUNTIME_SENTENCES[reason] } },
  };
}
