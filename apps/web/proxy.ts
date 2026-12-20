import { type NextRequest, NextResponse } from "next/server";
import { hostCsp } from "./lib/host-csp";
import { configuredAppViewer } from "./lib/mini-app-viewer";

export { frameSrcPolicy } from "./lib/host-csp";

/** Generate once per render. Next obtains its nonce from the internal request, next-themes from the layout. */
export function proxy(request: NextRequest): NextResponse {
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(24))));
  const policy = hostCsp(nonce, configuredAppViewer());
  const headers = new Headers(request.headers);
  headers.delete("content-security-policy-report-only");
  headers.set("content-security-policy", policy);
  headers.set("x-nonce", nonce);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set("content-security-policy", policy);
  return response;
}

export const config = {
  // Every page, including Files URLs that end in a file name (`…/files/sandbox/report.html`): never a generic "has a
  // dot" exclusion. Skipped: Next's own assets, the self-hosted pdf.js and emoji data, and the two root files.
  matcher: ["/((?!_next/|pdfjs/|emojibase/|favicon\\.ico$|robots\\.txt$).*)"],
};
