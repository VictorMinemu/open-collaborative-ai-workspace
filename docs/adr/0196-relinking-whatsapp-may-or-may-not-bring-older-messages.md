# ADR-0196 · Linking WhatsApp again may or may not bring older messages

**Status** Accepted. Supersedes point 6's last sentence of
[ADR-0190](0190-whatsapp-chats-allowed-after-linking-and-late-contacts.md); the rest of ADR-0190 is unchanged.

**Date** 2026-12-30

## Context

ADR-0190 made the personal agent say, in a fixed sentence outside the untrusted envelope, that linking WhatsApp again
does not bring older messages back. The link screen (`picker.noHistoryBody`) says that linking again may bring them,
but that WhatsApp does not always send them. Both cannot be true. What WhatsApp sends after a new link is the phone's
choice, and nothing on our side can promise it either way.

## Decision

The agent's fixed sentence says that linking WhatsApp again may or may not bring older messages back, that it must
never promise it and never suggest it as a fix. The screen keeps its wording. Relinking stays the person's own choice,
made from the screen, never an agent's proposal.

## Consequences

- Agent and screen agree. A person who relinks is not promised history, and is not told it is pointless.
- The sentence is still built by the plugin from fixed text, never from message content.
