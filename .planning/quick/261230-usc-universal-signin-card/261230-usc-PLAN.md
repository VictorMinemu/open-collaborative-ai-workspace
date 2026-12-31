---
quick_id: 261230-usc
mode: quick
date: 2026-12-30
adr: 0188
---

# The sign-in card works on any site

A person asked to sign in always gets a useful card, on a site nobody has prepared. The agent reads the page and says
what the card asks. The platform checks it, writes the values and proves the result.

## Findings (checked, not assumed)

1. On a large social network all four public sign-in pages ended as `unknown`: ways to sign in that are links, a password
   field marked `new-password`, a hidden decoy password and a code field shown before a code is sent. The site does not
   refuse the browser when its pages load.
2. "Signed in" was decided after a hand back by a page with nothing to ask and a changed cookie. Sites change cookies with
   nobody there.
3. The same fields shown again counted as a refusal.
4. When a page crashed, `sandboxd` forgot it and the browser agent kept it, so later calls hung or answered `no_context`.

## Tasks

1. **contracts, db**: what the agent says (`next`, fields, options, button, sentence), what the card shows, how a sign-in
   ended (`end_note`).
2. **infra/sandbox**: check what was pointed at, write it, prove a sign-in against a clean browser.
3. **api**: one card that follows the agent's description. Strictest reading, no other site in its words, nothing sealed
   without proof over a good session.
4. **openclaw-channel**: the tool and its sentences. An opt-in evaluation with a real model.
5. **web**: whose words are whose, waiting, blocked, unconfirmed.
6. Hostile pages, unknown shapes and languages as tests. ADR-0188.
