/**
 * The model-facing sentences of a sign-in (07.8 UI-SPEC; reworded by ADR-0152: the card asks, the agent never sends the
 * person to sign in by themselves). `posted`, `signedInNow` and `noForm` are the answers of `ocw_browser_signin`; `skipped` is what the card's outcome tells the model in the requester's
 * card-action turn (07.8-21, `cardAction.signIn`); `signedIn` is that turn's instruction once they signed in. A leaf
 * module, so the mention mapper reads them without importing the tools (no import cycle). `expired` delivers no turn
 * (nobody acted, like an approval that expired); the requester sees it on the card.
 */
export const SIGNIN_SENTENCES = {
  posted:
    "I posted a card that asks {requester} for exactly what {host} asks, and the workspace fills it in. Tell them in one short sentence to answer the card. Don't tell them to sign in themselves, and never ask for a password or a code in the chat. You continue by yourself once they are in.",
  signedInNow:
    "You are in: {requester}'s saved sign-in worked on {host}. Take a new ocw_browser_snapshot to check it and continue the task. Never type or reveal a password.",
  noForm:
    "The page on {host} is not asking for a sign-in, so nothing was posted. Take a new ocw_browser_snapshot: if you need an account, open the site's own sign-in page and call ocw_browser_signin again. If this is that page, call it again with manual true and {requester} will do it in the live view.",
  skipped:
    "{requester} chose not to sign in to {host}. Don't ask again in this turn; tell them what you can do without it.",
  expired: "No one signed in to {host} in time. Tell {requester} they can ask again.",
  notAllowed: "Signing in only works in {requester}'s private chat with you. Tell them to ask you there.",
  moduleOff: "The browser is turned off for {requester}.",
  signedIn:
    "You are signed in to {host} as {requester}. Take a new ocw_browser_snapshot first, check that you are in, say so in a few words and continue the task. Never type or reveal a password.",
} as const;
