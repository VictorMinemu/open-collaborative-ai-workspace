import type { IncomingMessage } from "node:http";

// Only the main process's initial metadata request is anonymous in the
// protected auth and session journeys. No headers selecting a member,
// credentials, request body or alternate destination are accepted.
const metadataHeaders = new Set([
  "host",
  "accept",
  "accept-encoding",
  "accept-language",
  "connection",
  "sec-fetch-mode",
  "user-agent",
]);
export function viewerProbe(api: string, ordinary = false) {
  const endpoint = new URL(api);
  if (
    endpoint.origin !== api ||
    endpoint.protocol !== "http:" ||
    endpoint.hostname !== "127.0.0.1" ||
    !endpoint.port
  )
    throw new Error("Expected a disposable API origin");
  // Ordinary startup first checks the server in onboarding. Both checks
  // are anonymous, fixed-path GETs. The proof entry only does discovery.
  const expected = ordinary ? 2 : 1;
  let seen = 0;
  return {
    seen: () => seen === expected,
    accepts({ method, url, headers }: Pick<IncomingMessage, "url" | "headers" | "method">) {
      if (
        seen >= expected ||
        method !== "GET" ||
        url !== "/health" ||
        headers.host !== endpoint.host ||
        !Object.keys(headers).every((key) => metadataHeaders.has(key))
      )
        return false;
      seen++;
      return true;
    },
  };
}
