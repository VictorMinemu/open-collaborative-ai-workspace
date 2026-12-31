import { BUILTIN_TOOLS as T } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { type WhatsAppOfferInput, whatsappOffer } from "./whatsapp-offer";

// Phase 34 (D-03, T-34-12-01): which WhatsApp tools and actions a turn gets. Only the member's own personal agent, in
// that member's own direct turns, in runs of the follow-ups they created and in the item turns those runs open.
const direct: WhatsAppOfferInput = {
  personalOwner: true,
  humanIsOwner: true,
  scopeKind: "dm",
  ownerMessage: true,
  unattended: false,
  chain: false,
  invoked: false,
  importReview: false,
  automationSource: null,
  itemOfPersonalAutomation: false,
  access: "ok",
  link: { status: "connected" },
};
const run: WhatsAppOfferInput = {
  ...direct,
  ownerMessage: false,
  unattended: true,
  automationSource: "personal_whatsapp",
};
const item: WhatsAppOfferInput = {
  ...direct,
  ownerMessage: false,
  unattended: true,
  itemOfPersonalAutomation: true,
};
const nothing = { tools: [], readActions: [], draftActions: [], chatNames: false };

describe("the owner's direct turn", () => {
  it("offers reading with names and every draft action when the link works", () => {
    // The link offer stays allowed: the route answers `already_linked`, so the agent learns it from the API.
    expect(whatsappOffer(direct)).toEqual({
      tools: [T.whatsappRead, T.whatsappDraft],
      readActions: ["chats", "new", "read", "search"],
      draftActions: ["reply", "propose_chats", "offer_link"],
      chatNames: true,
    });
    for (const status of ["syncing", "paused"] as const)
      expect(whatsappOffer({ ...direct, link: { status } })).toEqual(whatsappOffer(direct));
  });

  it("offers only the link offer without a usable link", () => {
    const offerOnly = {
      tools: [T.whatsappDraft],
      readActions: [],
      draftActions: ["offer_link"],
      chatNames: false,
    };
    expect(whatsappOffer({ ...direct, link: null })).toEqual(offerOnly);
    for (const status of ["setup", "pairing", "disconnected"] as const)
      expect(whatsappOffer({ ...direct, link: { status } })).toEqual(offerOnly);
  });

  it("reads and drafts replies without chat names while the link needs attention", () => {
    // No chat names, so no proposal of work chats; the link card can still be offered to link again.
    expect(whatsappOffer({ ...direct, link: { status: "attention" } })).toEqual({
      tools: [T.whatsappRead, T.whatsappDraft],
      readActions: ["chats", "new", "read", "search"],
      draftActions: ["reply", "offer_link"],
      chatNames: false,
    });
  });

  it("does not need an untainted start (the reads taint it anyway)", () => {
    // `taintedAtStart` is not an input: a turn tainted from its start gets the same offer.
    expect(whatsappOffer({ ...direct })).toEqual(whatsappOffer(direct));
  });
});

describe("follow-up runs and their items", () => {
  it("reads new messages in a run of the owner's personal WhatsApp follow-up, and never drafts there", () => {
    expect(whatsappOffer(run)).toEqual({
      tools: [T.whatsappRead],
      readActions: ["new", "read", "search"],
      draftActions: [],
      chatNames: false,
    });
  });

  it("reads and drafts a reply in an item turn that run opened", () => {
    expect(whatsappOffer(item)).toEqual({
      tools: [T.whatsappRead, T.whatsappDraft],
      readActions: ["read", "search"],
      draftActions: ["reply"],
      chatNames: false,
    });
  });

  it("offers nothing to a run or an item of any other automation, or without a usable link", () => {
    expect(whatsappOffer({ ...run, automationSource: "other" })).toEqual(nothing);
    expect(whatsappOffer({ ...run, automationSource: null })).toEqual(nothing);
    expect(whatsappOffer({ ...item, itemOfPersonalAutomation: false })).toEqual(nothing);
    expect(whatsappOffer({ ...run, link: null })).toEqual(nothing);
    expect(whatsappOffer({ ...item, link: { status: "pairing" } })).toEqual(nothing);
  });

  it("keeps a run in attention to the messages it can read", () => {
    expect(whatsappOffer({ ...run, link: { status: "attention" } }).readActions).toEqual([
      "new",
      "read",
      "search",
    ]);
  });
});

describe("turns that never get WhatsApp", () => {
  const cases: Array<[string, Partial<WhatsAppOfferInput>]> = [
    ["a team bot", { personalOwner: false }],
    ["a turn whose human is not the link owner", { humanIsOwner: false }],
    ["a shared conversation", { scopeKind: "dm_shared" }],
    ["a channel", { scopeKind: "channel" }],
    ["a consult hop", { chain: true }],
    ["an invoked skill", { invoked: true }],
    ["an import review", { importReview: true }],
    ["the switch off", { access: "not_enabled" }],
    ["the grain denied", { access: "not_allowed" }],
    ["a former member", { access: "not_member" }],
  ];
  for (const [name, change] of cases) {
    it(`offers nothing to ${name}`, () => {
      expect(whatsappOffer({ ...direct, ...change })).toEqual(nothing);
      expect(whatsappOffer({ ...run, ...change })).toEqual(nothing);
      expect(whatsappOffer({ ...item, ...change })).toEqual(nothing);
      expect(whatsappOffer({ ...direct, link: null, ...change })).toEqual(nothing);
    });
  }

  it("offers nothing to an unattended turn that is neither a follow-up run nor its item", () => {
    expect(whatsappOffer({ ...direct, unattended: true })).toEqual(nothing);
    expect(whatsappOffer({ ...direct, ownerMessage: false })).toEqual(nothing);
  });
});
