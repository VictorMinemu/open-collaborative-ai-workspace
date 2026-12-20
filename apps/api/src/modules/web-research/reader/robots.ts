import { createHash } from "node:crypto";
import robotsParser from "robots-parser";
import type { Core } from "../../../core";
import { originOnly } from "../url";
import { fetchPage } from "./fetch";

/** Only used for non-interactive reads. A server outage must not turn a prior denial into an allow. */
export async function robotsAllows(
  core: Pick<Core, "env" | "bus">,
  orgId: string,
  url: string,
): Promise<boolean> {
  const origin = originOnly(url);
  const robots = `${origin}/robots.txt`;
  const key = `web:robots:${orgId}:${createHash("sha256").update(origin).digest("hex")}`;
  let text = await core.bus.pub.get(key);
  if (text === null) {
    const reply = await fetchPage(core, robots, { maxBytes: 512_000, accept: "text/plain" });
    if (!reply.ok) {
      if (reply.status !== 404 && reply.status !== 410) return false;
      text = "";
    } else text = new TextDecoder().decode(reply.bytes);
    await core.bus.pub.set(key, text, { EX: 86400 });
  }
  // Very large wildcard patterns could cause pathological matching. Fail closed.
  if (text.split(/\r?\n/u).some((line) => line.length > 4096 || (line.match(/\*/gu)?.length ?? 0) > 8))
    return false;
  return robotsParser(robots, text).isAllowed(url, "OCW-WebResearch") === true;
}
