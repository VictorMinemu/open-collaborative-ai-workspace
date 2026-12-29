# 0150. Permission given in the chat

## Status

Proposed. Supersedes, for a personal agent's private chat with its owner, the parts of ADR-0026, 0060, 0062, 0063, 0067, 0125 and 0129 that require a tap on a card after the owner has already asked for the action.

## Date

2026-12-28

## Context

A person told their agent "do it" and still got a card to accept. The card repeated a decision they had just made. Dropping approvals would let an email, a web page or another agent act in their name.

Two questions were mixed together: did the person agree, and can we prove it was them. The first needs judgement, which the agent's model has. The second needs facts, which the server has.

## Decision

The model judges and the server proves.

**Permission with the call.** Tools that can ask carry two optional parameters: the message the agent relies on, and whether it covers this action or an ongoing series. The plugin sends them in one header with ids only. No list of words decides consent anywhere.

**What the server proves.** The message was written by the turn's human, from an app session that is still open, in this conversation, within 24 hours. It is not edited, deleted, quoted, transferred, or written by an agent or the platform. Permission must be the person's last word: nothing newer from them than the message itself for one action, or than what the turn has received for a series. When they write while the agent works and that message joins the turn, the joined message is the current one; one that is still queued makes the action ask, because it may say stop. A card the person declined later cancels every earlier message as permission. One message covers at most 20 actions and never the same action twice, and a message that answered a waiting card covers no other action of that kind. One exception: "no, send it to Luis" lets a call go to Luis when that message itself names them, every destination is an email address, and none belongs to somebody the declined call would have reached. The turn is live, has a person waiting, and belongs to the private chat of a personal agent with its owner. Work with nobody present is unchanged.

**What happens.** The request is stored, hashed, decided and applied through the code behind the card's own button, as that person. If deciding or applying is not possible, the attempt is undone and the card waits as before.

**Someone else's computer.** The message stands for pressing Start on a Work Zone proposal, never for the permission of the device's owner. On another person's device the start waits for them as ADR-0154 describes, and the agent says so. A message never starts a waiting proposal that has other instructions than the ones it was given for.

**What still asks.** Rules set by an administrator, a person's own "always ask", independent reviewers, personal keys with their own confirmation, and any request someone else must decide. Payments, access changes, credentials, unrestricted modes and shell commands after a sign-in also ask. The server only accepts actions it can recognise from the tool: reading, writing, sending, sharing, publishing and deleting. It cannot recognise a payment behind a web button, a raw HTTP write or an API connector whose tool names were written by a member or an agent, so signed-in clicks on buttons, HTTP writes and API connector writes ask too. So do mail filters, webhooks and other settings that keep acting afterwards, opening an existing project to a team or a folder, creating one with extra teams, and saving bank details or other sensitive text to shared memory. Reading does not. In the browser, following links and filling in fields do not either, on a site the person named. An ongoing permission never covers deleting.

**After outside content.** The person's yes still counts, but outside text must not choose who receives something. This applies from the first time the chat's agent reads outside content, not only in that turn, because the model keeps it in its context. A call runs only if each address, link and phone number was written by the person, was shown in the agent's message they answered, or belongs to a member or an earlier approved recipient they named. In the very turn that read outside content, a destination id must meet the same rule, and the text of a message must be the person's own words or a draft they were shown. Text that the page hides, such as the message behind a card, or that the agent edited later was not shown. Anything else shows the card, once. A stored proposal, such as a new session or a schedule, always shows its card in that turn. A change to a session stays direct when that session is the only one the agent read or was woken about. Text that acts again later (schedules, skills, memory, the profile) or that goes to a session running commands unattended (auto or full access) must be the person's own words, or a draft they were shown, in every later turn as well. The server compares it line by line and in order; a short name may only use words from them.

**Yes to a waiting card.** `ocw_approval_answer` decides the frozen request with the person's current message, which must be newer than the card. A card the person may decide alone can be answered this way, a payment included when the card shows all of it. Once outside content has reached the chat, three more things must hold: the card is the only one posted since the person last wrote and their message has approved nothing yet, the card shows the whole action, and the action is one the server recognises. Everything listed under "What still asks" then needs the tap. It is refused on a turn that has read outside content and for a request with a separate review. A written no always works. The tool takes one platform slot (reserve 70, catalog 58).

**A tapped answer.** Choosing an option in a question from the agent is a message from the person. They saw its text, so it counts like answering a draft.

**Receipt.** The approval's own card, already decided, shown as one quiet line with a link to the message. A yes to a waiting card keeps the card and adds the same link. If the same action was already waiting on a card, that card closes with the action, so none is left behind. The approval stores the message id and the breadth. The audit carries ids, never text.

## Consequences

The model can misjudge a sentence. The harm is bounded: only the owner's own rights, only actions they may confirm alone, never a payment or an access change, and always with a receipt. Spanish evaluation cases measure that judgement.

An address first seen in outside content shows one card; after that approval the person can just name its owner.

In a later turn after outside content, the server checks who receives a message, not what it says. A person who names the recipient and says "send it" without having seen the text relies on the agent's judgement and on the receipt.

Messages that arrive through an external messenger do not carry a signed-in session, so they do not grant permission.

The migration comes before the API, and the API before the plugin. An older plugin sends no permission and keeps today's cards.
