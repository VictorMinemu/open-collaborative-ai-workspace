import { createHash } from "node:crypto";
import { canonicalJson } from "@ocw/contracts";

export function appHash(domain: string, value: unknown): string {
  return createHash("sha256")
    .update("ocw/mini-apps/abi-1/")
    .update(domain)
    .update("\0")
    .update(canonicalJson(value))
    .digest("hex");
}
