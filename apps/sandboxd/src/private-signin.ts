import { PrivateSignInOperation, PrivateSignInResult, type SandboxdTarget } from "@ocw/contracts";

type State = {
  generation: string;
  busy: boolean;
  failed: boolean;
  confirmed: boolean;
  terminal: boolean;
  expires: number;
  done: Set<string>;
};
type Context = {
  id: string;
  target: SandboxdTarget;
  takeover: boolean;
  privateGeneration: string | null;
  subscribers: { [Symbol.iterator](): Iterator<{ end(): void }>; clear(): void };
};
const current = new WeakMap<Context, State>();
function refuse(): never {
  throw new Error("Private operation unavailable");
}

/** The broker's context lookup already checks its namespace and bot. Fence both
 * output and command admission synchronously, even if the source never answers. */
export async function privateBrowserOperation(
  ctx: Context,
  input: PrivateSignInOperation,
  send: () => Promise<unknown>,
): Promise<PrivateSignInResult> {
  const parsed = PrivateSignInOperation.safeParse(input);
  if (
    !parsed.success ||
    input.contextId !== ctx.id ||
    input.target.orgId !== ctx.target.orgId ||
    input.target.agentId !== ctx.target.agentId ||
    !ctx.takeover
  )
    refuse();
  const { generation, intent } = input;
  const expires = Date.parse(input.expiresAt);
  const now = Date.now();
  if (expires <= now || expires > now + 120000) refuse();
  let state = current.get(ctx);
  if (intent === "suspend") {
    if (ctx.privateGeneration || state) refuse();
    ctx.privateGeneration = generation;
    state = {
      generation,
      busy: false,
      failed: false,
      terminal: false,
      confirmed: false,
      expires,
      done: new Set(),
    };
    current.set(ctx, state);
    for (const sink of [...ctx.subscribers]) sink.end();
    ctx.subscribers.clear();
  }
  if (
    !state ||
    ctx.privateGeneration !== generation ||
    state.generation !== generation ||
    state.busy ||
    state.failed ||
    state.terminal ||
    now >= state.expires ||
    state.done.has(intent) ||
    (intent !== "keep" && expires !== state.expires) ||
    (intent !== "sign_in" && intent !== "suspend" && intent !== "keep" && !state.confirmed)
  )
    refuse();
  state.busy = true;
  try {
    const result = PrivateSignInResult.safeParse(await send());
    const expected =
      intent === "suspend" || intent === "keep"
        ? "suppressed"
        : intent === "hand_back"
          ? "ready"
          : "confirmed";
    if (
      !result.success ||
      ctx.privateGeneration !== generation ||
      !ctx.takeover ||
      Date.now() >= state.expires ||
      result.data.generation !== generation ||
      result.data.status !== expected
    )
      refuse();
    if (intent === "keep") state.expires = expires;
    else state.done.add(intent);
    if (intent === "sign_in") state.confirmed = true;
    if (intent === "hand_back") state.terminal = true;
    return result.data;
  } catch {
    state.failed = true;
    return refuse();
  } finally {
    state.busy = false;
  }
}
