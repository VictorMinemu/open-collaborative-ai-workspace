# ADR-0191 · The agent finds every account its person may use

**Status** Accepted

**Date** 2026-12-30

Narrows [ADR-0166](0166-several-accounts-of-one-service.md) and
[ADR-0182](0182-company-services-ready-and-a-clear-connect-card.md). The order of accounts stays in `pickAccount`, who may
use each one in `app.connector_account_candidates`, and the rights in `decideAccountAudience`.

## Context

A person asked their agent for the mail of a mailbox shared with their team. The agent said it could not use it, and
offered to connect another one. The account was there and it worked. Two separate causes, each with its own test:

- **The list was cut at five names and did not say so.** Own accounts come first, so somebody with five of their own
  never saw a shared one. The refusals that ask for an account and the files card had the same cut.
- **One account of their own hid the shared ones.** ADR-0182 offered a company or team account of a service only to
  whoever had none of their own there.

Around them, `already_connected` did not say which account was meant, a list of who uses a service showed accounts the
person only manages as if they could use them, and the limit of five accounts was found out only after signing in at the
provider, as "you can't do this anymore".

## Decision

**The agent is told of every account its person may use from there**: its name, whose it is (their own, a team's, the
company's, or shared with them by name) and whether it must sign in again. The model decides which one the person means.
Nothing in the code compares what they wrote with an address or a domain.

**Own and shared accounts are offered together.** This is what changes in ADR-0182. Offering and calling read the same
set, so what is listed can be called.

- A read that names no account still uses the person's own default.
- A change names its account (ADR-0166), and the person's permission is asked as before.
- The company's rule goes with the account, not with the service: a change through a shared account always asks,
  whatever the person's own account of that service would do. The own ones keep their rule.
- Shared accounts stay out of unattended work, colleagues' requests and deliveries that bring outside content. The
  turn stores whether its delivery brought any, and every later call of it reads that, never the turn's present marks:
  a mail the turn read since does not close them.

**No list of accounts is cut in silence.** Every account shows, or the answer says how many do not and that any of them
works by its exact name. A stored choice card holds 50 and says the same. The limit of five own accounts per service stays.

**Who may not use an account never learns that it exists.** Asking for it gives the same answer as asking for one that
does not exist. In a conversation other people read, lists and `already_connected` name only the accounts every reader may
use, and never a team. `ocw_connections` then always says that it names only those, whether or not there are more. A
person who manages an account and may not use it sees it in their private chat, marked as such.

**Connecting starts from what is there.** `already_connected` names the accounts that serve and tells the model to use one.
A new account is connected only when it is named and none by that name is there. This also covers a person who has no
account of their own and asks to connect the service: the agent hears of the shared one first.

**A full set of accounts is said before the sign-in.** The limit is checked when the agent asks, when the person taps,
before the provider is contacted, and again when the account is saved. The card says which limit it was and what to do.
Signing in again to an account that stopped working still goes on at the limit.

**Two accounts with one name stay apart.** A shared account called like one of the person's own is named with
"(shared)" after it, and the name without it keeps meaning their own. A name made this way is numbered when another
account already answers to it, so a name never reaches the wrong account.

## Consequences

- A shared account shows the name it was given, not its mailbox. Reading the address would need a call to the provider
  for each account connected so far, and showing it to people it was never shown to. Whoever shares an account gives it
  a name its team recognises.
- The names of shared accounts are unique per service. Whoever shares one under a name already taken by an account they
  may not see is told only that the name can't be used.
- No migration, and versions can be mixed. An OpenClaw channel build from before refuses a list of more than five
  accounts, so the first five stay in `accounts` and the next ones go in the new `moreAccounts`. That build still sees
  five until it is updated.
- In the Work Zone the account argument lists up to 50 names. Past that it takes any name and says how many there are.
