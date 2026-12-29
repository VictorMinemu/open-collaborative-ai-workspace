# 261229-adi: the agent does it, researches first and configures the app

Point 16 of the 2026-12-28 review. Decisions taken for Víctor (asleep, delegated):

- **D-01** One tool, `ocw_settings` (`read`, `change`), over a closed list of typed operations. No operation takes a
  route, a table or a free field name. One more reserved turn slot.
- **D-02** Every change is a proposal the person approves on a card (`settings.change`, `server_apply`, one-use,
  hash-bound). Point 14 (ADR-0150, not merged here) decides later when a card is not needed.
- **D-03** The change is applied by the function the settings screen's route calls, as the person who approved, with the
  permission decided again. A setting that moved since the card fails with `settings_changed`.
- **D-04** Only the owner's own private turn with their personal agent. Refused after outside content.
- **D-05** Areas: `hr` first and complete; then `me` and two harmless `company` settings. Access, credentials, limits
  that cost money and the agent's own configuration stay on their screens (INVENTORY §3).
- **D-06** The tool schema stays small: `read` returns the current values, what is missing and the shape of each change.
- **D-07** Without permission the agent says so and names who can.
- **D-08** The guidance is replaced before it grows; Spanish behaviour evals run against the real guidance text and need
  an explicit opt-in to use a model.
- **D-09** Website sign-up is a built-in skill, one account per request, with the browser and mail the bot already has.
