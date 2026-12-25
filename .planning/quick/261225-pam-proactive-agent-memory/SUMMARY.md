# Proactive agent memory

Agents hardly saved anything because the turn guidance and the `ocw_memory_save` description told them to wait for an explicit request. Both now tell them to save what the person states, in the same turn and before outside content taints it. The owner's skill ships as `ocw-memory`, adapted to English, and the guidance requires reading it before the first change in a conversation. No permission, approval or secret check changed. See ADR 0126.

Dry run with a small model and simulated tools: 0 of 12 facts recorded with the former text and 12 of 12 with the new one, one of them as a shared proposal. The skill was read first in 11 of 12. Small talk, a one-off request, a password and a note planted by a web page in the previous turn were not saved. A note missed after outside content is dropped, not carried to a later turn. The first wording never led the model to the skill, so the read became a required first step. Not exercised on a live cell.
