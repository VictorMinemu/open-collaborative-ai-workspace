/**
 * The model-facing sentences of a sign-in (07.8 UI-SPEC; ADR-0152: the card asks, the agent never sends the person to sign
 * in by themselves; ADR-0188: the agent understands the page and says what the card asks). The first group answers
 * `ocw_browser_signin`; `signedIn` to `look` are what the card tells the model in the person's card-action turn
 * (`cardAction.signIn`). A leaf module, so the mention mapper reads them without importing the tools (no import cycle).
 * An expired card delivers no turn (nobody acted, like an approval that expired); the person sees it on the card.
 */
const LOOK =
  "Take an ocw_browser_snapshot and call ocw_browser_signin again with what the page shows: the next thing it asks, refused true if it did not take the last answer, or next in when they are in.";

export const SIGNIN_SENTENCES = {
  posted:
    "The card asks {requester} for that on {host}, and the workspace puts their answer in the page. Tell them in one short sentence to answer the card. Don't tell them to sign in themselves, and never ask for a password or a code in the chat. You get a turn when they answer. Don't wait for it now.",
  filled: `{requester}'s saved sign-in went into those fields on {host}, so nobody was asked. ${LOOK}`,
  looking: `You can read the page on {host} now. ${LOOK}`,
  signedInNow:
    "{requester} is in on {host}. Take a new ocw_browser_snapshot and continue the task. Never type or reveal a password.",
  unconfirmed:
    "The sign-in on {host} ended, but nothing there proves that {requester} is in. Take a new ocw_browser_snapshot to check, and tell them that plainly before you go on. Don't say it worked if you can't see it.",
  blocked:
    "The card tells {requester} that {host} does not let this browser in. Don't open it or try again. Say it in one sentence and propose another way: a connector for that service, or what you can do without it.",
  skipped:
    "{requester} chose not to sign in to {host}. Don't ask again in this turn; tell them what you can do without it.",
  notAllowed: "Signing in only works in {requester}'s private chat with you. Tell them to ask you there.",
  moduleOff: "The browser is turned off for {requester}.",
  signedIn:
    "You are signed in to {host} as {requester}. Take a new ocw_browser_snapshot first, check that you are in, say so in a few words and continue the task. Never type or reveal a password.",
  answered: `{requester} answered the card, and their answer is in the page on {host}. ${LOOK} Say nothing to them until it asks for something else or they are in.`,
  changed: `{requester} answered the card, but the page on {host} had changed, so nothing was written. ${LOOK}`,
  handedBack: `{requester} did their part on the page of {host} and gave it back to you. ${LOOK}`,
  look: `The page of the sign-in on {host} may have moved on. ${LOOK}`,
} as const;
