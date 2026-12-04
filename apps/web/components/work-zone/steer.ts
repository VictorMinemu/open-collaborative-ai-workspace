import type { WorkPrompt, WorkSession } from "@ocw/contracts";
import { ApiRequestError } from "@/lib/api";
import { queuedPrompts, queuePositionLabel } from "./timeline-model";

/**
 * 07.13.1.1.4 (D-08, ADR-0051): when the web offers Steer (send a queued prompt into the turn that is running) and how
 * a steered prompt reads. Pure. The buttons are hints: `POST …/prompts/:pid/steer` decides every steer again.
 */

/** What a queued prompt's row shows: the Steer button, the files note, or nothing. */
export type SteerAvailability = "steer" | "files" | "hidden";

/** A turn is in flight (waiting on an approval included). */
const turnRuns = (s: Pick<WorkSession, "status">) =>
  s.status === "running" || s.status === "waiting_approval";

/**
 * Steer is offered on a person's queued prompt while a turn runs, on a device that steers for the session's runtime
 * (`steerable`, absent = an older API), to a viewer with `work_session.prompt`. A prompt with files says why it waits.
 */
export function steerAvailability({
  session,
  prompt,
  canPrompt,
}: {
  session: Pick<WorkSession, "status" | "steerable">;
  prompt: Pick<WorkPrompt, "status" | "authorAgent" | "attachments">;
  canPrompt: boolean;
}): SteerAvailability {
  if (!canPrompt || session.steerable !== true || !turnRuns(session)) return "hidden";
  if (prompt.status !== "queued" || prompt.authorAgent) return "hidden";
  return prompt.attachments.length > 0 ? "files" : "steer";
}

/** Handed to the device as a steer and not confirmed yet: the queue shows "Steering…". */
export const isSteering = (p: Pick<WorkPrompt, "status" | "steeredInto">): boolean =>
  p.status === "dispatched" && !!p.steeredInto;

const isApple = () => typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

/** The steer shortcut as the viewer's keyboard names it. */
export function steerShortcutLabel(apple: boolean = isApple()): string {
  return apple ? "⌘⇧Enter" : "Ctrl+Shift+Enter";
}

/** D-08: the Steer button's tooltip. */
export const STEER_TOOLTIP = (label: string): string => `Send into the current turn · ${label}`;

/** What the composer offers beside Queue: Steer, Steer disabled because the tray holds files, or nothing. */
export type ComposerSteer = "ready" | "files" | "hidden";

/**
 * D-08: while a turn runs on a device that steers, the composer adds Steer (button and ⌘/Ctrl+Shift+Enter) beside
 * Queue, for a viewer who may prompt. A `/command` never joins the queue, so it never steers.
 */
export function composerSteer({
  session,
  canPrompt,
  text,
  trayCount,
}: {
  session: Pick<WorkSession, "status" | "steerable">;
  canPrompt: boolean;
  text: string;
  trayCount: number;
}): ComposerSteer {
  if (!canPrompt || session.steerable !== true || !turnRuns(session)) return "hidden";
  if (text.trimStart().startsWith("/")) return "hidden";
  return trayCount > 0 ? "files" : "ready";
}

/**
 * Review IN-05: what ⌘/Ctrl+Shift+Enter does in the composer. Steer when it is ready; with files in the tray the key is
 * still taken (it never queues or inserts a newline instead) and the files note says why nothing was steered.
 */
export function steerShortcutAction(mode: ComposerSteer): "steer" | "explain" | "none" {
  return mode === "ready" ? "steer" : mode === "files" ? "explain" : "none";
}

/**
 * 07.13.1.1.6 (D-06): the composer's hint while its prompt will wait: it shows in the chat right away, and either Steer
 * sends it into the running turn or it says its place in the queue.
 */
export function composerQueueHint(steerReady: boolean, position: number): string {
  return `Will show in the chat · ${steerReady ? "Steer to send it now" : queuePositionLabel(position)}`;
}

/**
 * 07.13.1.1.6 (D-01): the queued prompt ⌘/Ctrl+Shift+Enter steers from an empty composer: the first in queue order
 * that offers Steer (a bot's prompt or one with files is skipped). null when none can.
 */
export function firstSteerable({
  session,
  prompts,
  canPrompt,
}: {
  session: Pick<WorkSession, "status" | "steerable">;
  prompts: readonly WorkPrompt[];
  canPrompt: boolean;
}): WorkPrompt | null {
  return (
    queuedPrompts(prompts).find((prompt) => steerAvailability({ session, prompt, canPrompt }) === "steer") ??
    null
  );
}

/**
 * 07.13.1.1.6 (D-01, D-06): what ⌘/Ctrl+Shift+Enter does in the composer. Typed text keeps queue-and-steer; an empty
 * composer steers the first steerable queued prompt; with files in the tray the key says why nothing was steered
 * (review IN-05); otherwise the key is left alone.
 */
export function composerShortcut({
  mode,
  text,
  first,
}: {
  mode: ComposerSteer;
  text: string;
  first: WorkPrompt | null;
}): "steer-text" | "steer-first" | "explain" | "none" {
  if (mode === "files") return "explain";
  if (mode !== "ready") return "none";
  if (text.trim()) return "steer-text";
  return first ? "steer-first" : "none";
}

/** The turn ended (or the prompt left the queue) between queueing and steering: it simply runs next, nothing to say. */
const SILENT = new Set(["not_running", "prompt_not_queued"]);

/** A steer refusal the composer keeps quiet about; every other failure toasts the API's sentence. */
export function silentSteerFailure(err: unknown): boolean {
  return err instanceof ApiRequestError && SILENT.has(err.code);
}
