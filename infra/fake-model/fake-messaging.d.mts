import type { IncomingMessage, ServerResponse } from "node:http";

/** Local fixture only. The authenticated control endpoint returns counts and run-scoped synthetic references. */
export function handleFakeMessaging(
  runKey: string,
): (request: IncomingMessage, response: ServerResponse) => Promise<boolean>;
