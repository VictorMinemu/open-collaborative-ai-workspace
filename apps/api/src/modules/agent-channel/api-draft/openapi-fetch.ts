import { AgentChannelApiDraftResponse, API_DRAFT_LIMITS } from "@ocw/contracts";
import type { Core } from "../../../core";
import { EgressRefusedError, egressFor, readCappedBytes } from "../../../lib/egress";
import { redirectHostOf, TEXTUAL } from "../../../lib/http-answer";
import { apiHostFindings } from "../../connectors";
import { draftRefusal } from "./openapi-parse";

/** A document is public. Never attach keys or follow a redirect to a different document. */
export async function fetchOpenApiDocument(core: Core, url: string) {
  const unreachable = draftRefusal("spec_unreachable");
  if (apiHostFindings(url, core).length) return unreachable;
  const maxBytes = API_DRAFT_LIMITS.specBytes;
  try {
    const res = await egressFor(core.env).fetch(
      url,
      { method: "GET", headers: { accept: "application/json, application/yaml, text/yaml, */*;q=0.1" } },
      { privateAllow: [], requireHttps: true, maxBytes, timeoutMs: API_DRAFT_LIMITS.specMs },
    );
    if (!res.ok || !TEXTUAL.test(res.headers.get("content-type") ?? "")) {
      await res.body?.cancel();
      if (res.ok) return draftRefusal("unsupported_spec");
      if (res.status >= 300 && res.status < 400) {
        const redirectHost = redirectHostOf(res.headers.get("location"), new URL(url));
        const withHost = { ...unreachable, redirectHost };
        if (redirectHost && AgentChannelApiDraftResponse.safeParse(withHost).success)
          return { ...unreachable, redirectHost };
      }
      return unreachable;
    }
    const { bytes, truncated } = await readCappedBytes(res, maxBytes);
    return truncated ? draftRefusal("spec_too_large") : { status: "fetched" as const, bytes };
  } catch (err) {
    return err instanceof EgressRefusedError && err.code === "too_large"
      ? draftRefusal("spec_too_large")
      : unreachable;
  }
}
