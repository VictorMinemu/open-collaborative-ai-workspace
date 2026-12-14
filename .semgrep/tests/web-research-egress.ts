// Parsed only by Semgrep. Both adapters and the reader must go through pinned, policy-checked egress.
// ruleid: ocw.raw-egress, ocw.web-research-egress
import { request } from "undici";
// ruleid: ocw.raw-egress, ocw.web-research-egress
import { get } from "node:https";
// ok: ocw.web-research-egress
import { isIP } from "node:net";
// ok: ocw.web-research-egress
import { egressFor } from "../../lib/egress";

function send(url: string, env: never) {
  // ruleid: ocw.raw-egress, ocw.web-research-egress
  fetch(url);
  // ruleid: ocw.raw-egress, ocw.web-research-egress
  globalThis.fetch(url);
  // ruleid: ocw.web-research-egress
  import("node:net");
  // ok: ocw.web-research-egress
  return egressFor(env).fetch(url);
}
