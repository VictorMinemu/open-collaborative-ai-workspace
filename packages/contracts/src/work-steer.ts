import { z } from "zod";
import { DEVICE_STEER_VERSION, RuntimeInfo } from "./device";
import type { RuntimeId } from "./session-events";

/**
 * 07.13.1.1.4 (D-01, D-02, D-08, ADR-0051): steer a queued Work Zone prompt into the running turn. The steer route's
 * refusals (409, the prompt stays queued) and the capability check shared by the API and the web.
 */

/** Why the steer route refused; the prompt stays in the queue in every case. */
export const SteerRefusal = z.enum([
  "not_running",
  "prompt_not_queued",
  "has_files",
  "steer_unsupported",
  "bot_prompt",
  "author_not_allowed",
  "account_unavailable",
]);
export type SteerRefusal = z.infer<typeof SteerRefusal>;

/** D-08: what the web says before anyone presses Steer on a prompt with attachments (images included). */
export const STEER_FILES_NOTE = "Files wait for the next turn";

/** One fixed sentence per refusal: the API's 409 message and the web's failure toast. Names no member, path or text. */
export const STEER_REFUSAL_TEXT: Readonly<Record<SteerRefusal, string>> = {
  not_running: "Nothing is running to steer into. The prompt stays in the queue.",
  prompt_not_queued: "Only a queued prompt can be steered.",
  has_files: `${STEER_FILES_NOTE}. The prompt stays in the queue.`,
  steer_unsupported:
    "This device can't steer a running turn yet. Update it (Settings › Devices); the prompt stays in the queue.",
  bot_prompt: "A bot's prompt waits for its own turn.",
  author_not_allowed: "Its author can't run prompts in this session now. The prompt stays in the queue.",
  // 07.13.1.1.4 review WR-06: the arbiter would move the session to another account (or refuse) before its next turn.
  account_unavailable:
    "The session's account can't take a steer now. The prompt stays in the queue and runs as its own turn.",
};

const RuntimeInfoList = z.array(RuntimeInfo);

/**
 * D-02: the device's stored runtime list (`devices.runtime_info`, from its hello or a maintenance snapshot) announces
 * steer for `runtime`. Anything that does not parse, a missing entry or another version answers false; never throws.
 */
export function steerSupported(runtimeInfo: unknown, runtime: RuntimeId): boolean {
  const parsed = RuntimeInfoList.safeParse(runtimeInfo);
  if (!parsed.success) return false;
  return parsed.data.some((entry) => entry.id === runtime && entry.steer === DEVICE_STEER_VERSION);
}
