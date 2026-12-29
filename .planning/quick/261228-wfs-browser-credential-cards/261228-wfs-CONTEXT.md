# Quick 261228-wfs: browser credential cards — Context

**Gathered:** 2026-12-28 · **Status:** ready for planning · **Coordinator reservation:** ADR-0152, migration `20270112090000`

## Boundary

The bot browser (sandboxd `brw`), not the Work Zone browser. A bot that meets a login gets the person's answers through
a chat card, the platform writes them in the page, and the resulting browser state survives closes and restarts.

## Decisions (requested; locked)

1. The card asks exactly the fields the page shows; the person never has to type in the live view.
2. One card per sign-in, updated step by step: second factor, email code, method choice, "is it you?", second password,
   phone approval (waits), rejected password (same step, with the reason).
3. Accepted credentials go to that person's vault for that exact https origin (visible opt-out) and are used
   automatically next time. One-time codes are never stored.
4. Browser state is per person × site × bot, saved after every operation, on hand back, while idle, and restored on
   open; an earlier export lost real sessions (see RESEARCH).
5. An expired site session is renewed with saved credentials; only what is missing is asked.
6. The bot verifies and says it is in; it never tells the person to log in. The live view stays for captchas and pages
   the form reader does not understand.
7. Settings shows and deletes saved sign-ins and saved browser sessions.

## Hard limits (requested; locked)

- The model never sees a password or a code: no chat text, prompt, snapshot, screenshot, log, audit or job.
- Values are sealed per member and used only in that member's turns.
- Values are written only in a top-level document of the exact https origin the card shows, checked in the same
  synchronous step that writes. No iframes. No captcha automation.
- ADR-0029 stays except what ADR-0152 changes, with the reason.
- `live-view.ts`, `live-expanded.tsx` and disconnect timings belong to thread 5: untouched.
- No real accounts, no `pnpm verify`, no push/PR/CI, no STATE/ROADMAP/STATUS/AGENTS edits.

## Discretion (decided here)

- Site = registrable domain (public suffix list, private suffixes on); IP addresses, single labels and non-default ports
  stay exact hosts.
- An identity provider host where the person typed during the sign-in is a *linked host* of the session (exact host).
- Session lifetime = the organization's maximum from sign-in, not the shortest cookie.
- Saved logins reuse `signin_profiles` (`auto_use`), never auto-used for rows saved before this change until the person
  picks them once on a card.
