// The versioned service runs in the API. This browser boundary knows only
// active control, the exact approved test application and bounded outcomes.
// Every suspended context is discarded after hand-back, never resumed.
const site = "https://signin.ocw.test";
const reject = () => {
  throw new Error("Private operation unavailable");
};
export const allowPublicOutput = (ctx, epoch) => !ctx.privateOperation && (ctx.outputEpoch ?? 0) === epoch;

function live(ctx, s) {
  const page = ctx.page;
  if (
    !ctx.takeover ||
    page !== s.page ||
    page.isClosed() ||
    ctx.navCount !== s.navigation ||
    ctx.pendingNav.size ||
    ctx.pendingDownloads ||
    ctx.downloads.size ||
    page.frames().length !== 1 ||
    ctx.context.pages().length !== 1 ||
    ctx.context.pages()[0] !== page ||
    page.url() !== `${site}/login` ||
    Date.now() >= s.expires
  )
    reject();
}
export async function privateStep(ctx, input, stop) {
  const { intent, generation } = input;
  const expires = Date.parse(input.expiresAt);
  if (
    input.origin !== site ||
    input.serviceId !== "ocw-signin-fixture" ||
    input.serviceRevision !== 1 ||
    input.contextId !== ctx.id ||
    !ctx.takeover ||
    typeof generation !== "string" ||
    !/^[\da-f-]{36}$/i.test(generation) ||
    !Number.isFinite(expires) ||
    expires <= Date.now() ||
    expires > Date.now() + 120000
  )
    reject();
  if (intent === "suspend") {
    if (ctx.privateOperation || ctx.humanInput) reject();
    const state = {
      generation,
      expires,
      page: ctx.page,
      navigation: ctx.navCount,
      state: "fencing",
      done: new Set(),
    };
    ctx.outputEpoch = (ctx.outputEpoch ?? 0) + 1;
    ctx.privateOperation = state;
    ctx.refs.clear();
    ctx.opDownload = null;
    ctx.lastFocusSensitive = null;
    ctx.buttons = 0;
    live(ctx, state);
    await stop();
    live(ctx, state);
    if (ctx.frames || state !== ctx.privateOperation) reject();
    state.state = "suppressed";
    return { generation, status: "suppressed" };
  }
  const s = ctx.privateOperation;
  if (!s || s.generation !== generation || s.state !== "suppressed" || s.done.has(intent)) reject();
  live(ctx, s);
  if (intent === "keep") {
    s.expires = expires;
    return { generation, status: "suppressed" };
  }
  if (
    expires !== s.expires ||
    !["sign_in", "factor", "mail", "hand_back"].includes(intent) ||
    (intent !== "sign_in" && !s.done.has("sign_in"))
  )
    reject();
  s.done.add(intent);
  if (intent === "hand_back") {
    s.state = "ended";
    return { generation, status: "ready" };
  }
  return { generation, status: "confirmed" };
}
