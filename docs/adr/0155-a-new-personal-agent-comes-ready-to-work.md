# ADR-0155 · A new personal agent comes ready to work, and its sandbox always says why it is not

**Status** Accepted. Amends ADR-0029 (per-bot switches of a new personal agent, the sandbox status people read).

**Date** 2026-12-28

## Context

In the meeting of 2026-12-28 a person opened their agent's files. The list showed and went, "Loading" blinked, and the
sandbox "couldn't be loaded", with a Try again that changed nothing. They also asked what a sandbox is. Later in the same
meeting Internet, Sandbox and Browser had to be turned on by hand on somebody else's new agent.

Two causes were reproduced:

- `bot_sandboxes.state` keeps the outcome of the **last start**. One start that fails stores `unavailable`, and an API that
  restarts in the middle of one leaves `starting`. Only the next successful start replaces it. The page read that row as
  the state of the service, never asked for the files, and Try again read the same row.
- The web dropped what it showed whenever a refresh failed, and a list that never arrived went back to "Loading" on every
  attempt, each 10 seconds.

ADR-0029 leaves every bot's Sandbox and Browser switch off until its configurer turns it on. For a personal agent that
person is its owner, who does not know the switches exist.

## Decision

**A new personal agent is created with Internet, Sandbox and Browser switched on.**

- They are written explicitly when the agent is created. The defaults for a missing switch stay off, so an agent that
  already exists never changes, whether somebody turned a switch off or never touched it. There is no migration.
- They are the agent's own switches and nothing more. The organization's bot policy, its Sandbox & Browser switch (still
  off by default), the kill switch, module access and every deny rule decide each turn as before.
- The browser reaches the web without asking the bot policy for internet. It starts off when that policy keeps personal
  agents offline, when a rule denies the owner `bot.internet`, and when the agent comes from a template made without
  internet.
- What a template sets wins. Team bots keep their switches off: they have an audience, not an owner.
- `agent.created` records the three values.

**The sandbox status says what is true now.**

- When the stored state is `unavailable`, or `starting` for more than five minutes, the status route asks sandboxd before
  it answers, outside the transaction and for at most five seconds. If sandboxd answers, the sandbox reads as stopped. The
  row is not written by a read.
- Starting a sandbox whose container does not exist creates it. Before, a restart answered "not found" and stored one more
  failure.
- `blocked` names the switch in the way (`org_off`, `killed`, `bot_off`), and `viewerCan.settings` whether the person may
  open the organization's settings. Both are optional on the wire: an installed app reads an older server.
- In sandboxd, a container that goes away between finding it and running in it is looked for once more. Gone twice is the
  service failing. It used to read as a workspace without files.

**A page never empties what it shows because a refresh failed.** The last answer stays, marked "Not updated", and the page
keeps trying. Only an answer that takes access away (403 or 404) removes it. Files list whatever the state of the sandbox:
asleep, starting or switched off. Every state says what a sandbox is, in one sentence, and what the person can do.

## Consequences

- New personal agents are offered more tools per turn, which costs some more tokens. Containers still start only when the
  agent uses one, and the limits of ADR-0136 hold.
- An organization that turns Sandbox & Browser on later finds it already on for the personal agents created since this
  decision. That is the point of its switch. An owner can still turn it off for their agent.
- Owners of agents created before turn the switch on themselves; the files page now offers it in place.
- The internet part is read once, when the agent is created. As before this decision (ADR-0029), an admin who later
  denies internet does not stop a browser that is already on: that takes the Browser module, `browser.use` or the
  Sandbox & Browser switch, all asked at every call. Tying the browser to internet at every call would change agents that
  exist, so it is left as an open decision.
- The daily limit of a new personal agent does not change.
