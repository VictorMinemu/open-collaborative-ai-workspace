import { Agent, fetch as undiciFetch } from "undici";

/** No header or body deadline of its own: the caller's `signal` is the only one. */
const patient = new Agent({ headersTimeout: 0, bodyTimeout: 0 });

/**
 * `fetch` for a request whose answer may take longer than the 300 s the built-in one waits for the headers (ADR-0164: an
 * hour of audio). The body crosses as bytes, because undici's own `fetch` does not know the global `FormData`.
 */
export const longFetch: typeof fetch = async (input, init) => {
  const request = new Request(input, init);
  const headers = Object.fromEntries(request.headers);
  const res = await undiciFetch(request.url, {
    method: request.method,
    headers,
    ...(request.body ? { body: new Uint8Array(await request.arrayBuffer()) } : {}),
    signal: request.signal,
    redirect: "error",
    dispatcher: patient,
  });
  return new Response(await res.text(), { status: res.status, headers: Object.fromEntries(res.headers) });
};
