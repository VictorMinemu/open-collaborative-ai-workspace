import { z } from "zod";
import type { Core } from "../../../core";
import { egressFor } from "../../../lib/egress";
import { callTool } from "../mcp-client";
import { connectionProviderFor } from "../providers/registry";
import type { ProviderAccountRef, ProviderContext } from "../providers/types";

/**
 * Which mailbox a person just connected (ADR-0166). The hosted sign-in never says, so two accounts of one service were
 * "Account 1" and "Account 2". The service's own profile tool does say: a fixed, read-only tool per service, called
 * once with the account that was just authorized. Best effort: without an answer the account keeps its numbered name.
 */
const PROFILE_TOOLS: Readonly<Record<string, string>> = {
  gmail: "GMAIL_GET_PROFILE",
  outlook: "OUTLOOK_GET_PROFILE",
};
/** The person waits on the sign-in page meanwhile. */
const PROFILE_TIMEOUT_MS = 8_000;
/** In this order: Microsoft leaves `mail` empty for a personal account and answers its sign-in name instead. */
const ADDRESS_FIELDS = ["mail", "emailAddress", "email", "userPrincipalName"] as const;

const Address = z.email().max(200);
const Bag = z.record(z.string(), z.unknown());

function bagOf(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "string") return Bag.safeParse(value).data ?? null;
  try {
    return Bag.safeParse(JSON.parse(value)).data ?? null;
  } catch {
    return null;
  }
}

/** The one address in a profile tool's answer, or null. The answer is untrusted text: only an address is kept. */
export function addressIn(content: string): string | null {
  const outer = bagOf(content);
  const data = bagOf(outer?.data) ?? outer;
  const profile = bagOf(data?.response_data) ?? data;
  for (const field of ADDRESS_FIELDS) {
    const parsed = Address.safeParse(profile?.[field]);
    // A guest's sign-in name ("ana_shop.test#EXT#@tenant.test") is no address anybody writes to.
    if (parsed.success && !parsed.data.includes("#")) return parsed.data.toLowerCase();
  }
  return null;
}

export async function addressOfHosted(
  core: Core,
  ctx: ProviderContext,
  ref: ProviderAccountRef,
): Promise<string | null> {
  const name = PROFILE_TOOLS[ref.toolkit];
  const provider = connectionProviderFor(core);
  if (!name || !provider) return null;
  try {
    const { target, auth } = await provider.mcpEndpoint(ctx, ref);
    const answer = await callTool(
      egressFor(core.env),
      target,
      auth,
      { name, arguments: {} },
      { timeoutMs: PROFILE_TIMEOUT_MS, redact: [] },
    );
    return answer.isError ? null : addressIn(answer.content);
  } catch {
    core.log.info(
      { accountId: ref.accountId, code: "address_unknown" },
      "connected account did not say who it is",
    );
    return null;
  }
}
