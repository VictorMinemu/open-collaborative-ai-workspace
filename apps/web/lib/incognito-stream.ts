import {
  PRIVATE_TEXT_BYTES,
  PrivateFrame,
  PrivateLease,
  PrivateOffer,
  PrivateOpen,
  PrivateStatus,
  PrivateStop,
  PrivateTurn,
} from "@ocw/contracts";
import { getRuntimeConfig } from "./config";
import { workspaceFetch } from "./workspace-transfer";

type Control = "open" | "status" | "stop" | "end";
const unavailable = () => new Error("Private connection unavailable");
async function call(action: Control | "offer" | "turn", body: unknown, signal: AbortSignal) {
  const route = action === "offer" ? "" : `/${action}`;
  const response = await workspaceFetch(`${getRuntimeConfig().apiUrl}/api/v1/me/incognito${route}`, {
    credentials: "include",
    cache: "no-store",
    redirect: "error",
    referrerPolicy: "no-referrer",
    signal,
    ...(action === "offer"
      ? { method: "GET" }
      : {
          method: "POST",
          body: JSON.stringify(body),
          headers: { "content-type": "application/json" },
          ...(action === "end" ? { keepalive: true } : {}),
        }),
  });
  if (!response.ok || response.redirected || !response.headers.get("cache-control")?.includes("no-store")) {
    await response.body?.cancel();
    throw unavailable();
  }
  return response;
}
export async function privateOffer(signal: AbortSignal) {
  return PrivateOffer.parse(await (await call("offer", undefined, signal)).json());
}
export async function privateControl(action: Control, body: unknown, signal = AbortSignal.timeout(4500)) {
  const schema = action === "open" ? PrivateOpen : action === "stop" ? PrivateStop : PrivateStatus;
  return PrivateLease.parse(await (await call(action, schema.parse(body), signal)).json());
}
export async function privateTurn(
  data: PrivateTurn,
  signal: AbortSignal,
  emit: (frame: PrivateFrame) => void,
) {
  const res = await call("turn", PrivateTurn.parse(data), signal);
  if (!res.headers.get("content-type")?.startsWith("application/x-ndjson")) {
    await res.body?.cancel();
    throw unavailable();
  }
  return readPrivateFrames(res, emit);
}

/** UTF-8 and frame boundaries are independent. Require one start and terminal frame.
 * Reject malformed, truncated, over-limit or extra data without retaining parser diagnostics. */
export async function readPrivateFrames(response: Response, emit: (frame: PrivateFrame) => void) {
  const reader = response.body?.getReader();
  if (!reader) throw unavailable();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const encoder = new TextEncoder();
  let started = false,
    ended = false,
    carry = "",
    bytes = 0,
    wire = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      wire += value.byteLength;
      if (wire > 4 * 1024 * 1024) throw unavailable();
      carry += decoder.decode(value, { stream: true });
      let split = carry.indexOf("\n");
      while (split !== -1) {
        if (ended) throw unavailable();
        const event = PrivateFrame.parse(JSON.parse(carry.slice(0, split)));
        carry = carry.slice(split + 1);
        if (!started) {
          if (event.type !== "started") throw unavailable();
          started = true;
        } else if (event.type === "started") throw unavailable();
        else if (event.type === "delta") {
          bytes += encoder.encode(event.text).length;
          if (bytes > PRIVATE_TEXT_BYTES) throw unavailable();
        } else ended = true;
        emit(event);
        split = carry.indexOf("\n");
      }
      if (carry.length > PRIVATE_TEXT_BYTES * 6 + 100) throw unavailable();
    }
    if (!ended || carry || decoder.decode()) throw unavailable();
  } catch {
    await reader.cancel().catch(() => {});
    throw unavailable();
  } finally {
    reader.releaseLock();
  }
}
