import { hasChatSecret } from "@ocw/contracts";
import { badRequest } from "../../lib/errors";

/** Never include a finding, sample, or input in a response or diagnostic. */
export function assertSafeChatText(text: string): void {
  if (hasChatSecret(text)) throw badRequest("Remove the sensitive text before sending.", "secret_detected");
}
