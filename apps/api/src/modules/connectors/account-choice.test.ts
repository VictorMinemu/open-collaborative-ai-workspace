import {
  CONNECTOR_ACCOUNT_REFUSAL_CODES,
  type ConnectorAccountAudienceKind,
  connectorLabelKey,
} from "@ocw/contracts";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type AccountCandidate,
  type AccountPick,
  accountCallNames,
  accountChoiceTie,
  pickAccount,
} from "./account-choice";

/**
 * 07.40 D-03 (CC-03, R-05, R-06): the whole order `pickAccount` applies, one case per step. Ranks are the SQL
 * resolver's: bot 3000, owner 2000, people 1000, units 100 + depth, company 0.
 */

let seq = 0;
const RANK: Record<ConnectorAccountAudienceKind, number> = {
  bot: 3000,
  owner: 2000,
  people: 1000,
  units: 101,
  company: 0,
};

function cand(
  label: string,
  audienceKind: ConnectorAccountAudienceKind,
  over: Partial<AccountCandidate> = {},
): AccountCandidate {
  seq += 1;
  return {
    accountId: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
    label,
    labelKey: connectorLabelKey(label),
    custody: audienceKind === "owner" ? "member" : audienceKind === "bot" ? "bot" : "org",
    audienceKind,
    rank: RANK[audienceKind],
    isDefault: false,
    status: "connected",
    legacyOrg: false,
    ...over,
  };
}

const chosen = (pick: AccountPick) => ("account" in pick ? pick.account.accountId : pick);

describe("pickAccount: the bot's fixed account (step 0)", () => {
  const bot = cand("Bot inbox", "bot");
  const own = cand("Work", "owner", { isDefault: true });
  const company = cand("Company", "company");

  it("the turn's bot account answers over every other candidate", () => {
    expect(chosen(pickAccount({ candidates: [company, own, bot] }))).toBe(bot.accountId);
  });

  it("a named account on a bot's fixed account refuses account_not_applicable", () => {
    expect(pickAccount({ candidates: [bot, own], requestedLabel: "Work" })).toEqual({
      refused: "account_not_applicable",
      accounts: [],
    });
  });
});

describe("pickAccount: the approval-bound account (step 1)", () => {
  const work = cand("Work", "owner", { isDefault: true });
  const personal = cand("Personal", "owner");
  const support = cand("Support", "units");

  it("the bound id answers, even when it is not the default and a label names another account", () => {
    expect(
      chosen(
        pickAccount({
          candidates: [work, personal, support],
          boundAccountId: personal.accountId,
          requestedLabel: "Work",
        }),
      ),
    ).toBe(personal.accountId);
  });

  it("a bound shared account answers too", () => {
    expect(chosen(pickAccount({ candidates: [work, support], boundAccountId: support.accountId }))).toBe(
      support.accountId,
    );
  });

  it("a bound id that is no longer a candidate refuses account_not_found, never a replacement", () => {
    const pick = pickAccount({
      candidates: [work, personal, support],
      boundAccountId: "00000000-0000-4000-8000-ffffffffffff",
    });
    expect(pick).toMatchObject({ refused: "account_not_found" });
  });

  it("the binding wins over the server's ask rule", () => {
    expect(
      chosen(
        pickAccount({ candidates: [work, personal], boundAccountId: work.accountId, accountChoice: "ask" }),
      ),
    ).toBe(work.accountId);
  });

  describe("a legacy grant (bound null)", () => {
    it("uses the person's own default", () => {
      expect(chosen(pickAccount({ candidates: [personal, work, support], boundAccountId: null }))).toBe(
        work.accountId,
      );
    });

    it("without own accounts, uses the organization's account from before 07.40", () => {
      const legacy = cand("Company", "company", { legacyOrg: true });
      const company2 = cand("Company 2", "company");
      expect(chosen(pickAccount({ candidates: [company2, legacy, support], boundAccountId: null }))).toBe(
        legacy.accountId,
      );
    });

    it("with own accounts but no default, refuses account_not_found (never the legacy org account instead)", () => {
      const legacy = cand("Company", "company", { legacyOrg: true });
      expect(pickAccount({ candidates: [personal, legacy], boundAccountId: null })).toMatchObject({
        refused: "account_not_found",
      });
    });

    it("with neither, refuses account_not_found", () => {
      expect(pickAccount({ candidates: [support], boundAccountId: null })).toMatchObject({
        refused: "account_not_found",
      });
      expect(pickAccount({ candidates: [], boundAccountId: null })).toMatchObject({
        refused: "account_not_found",
      });
    });
  });
});

describe("pickAccount: a named account (step 2)", () => {
  const work = cand("Work", "owner", { isDefault: true });
  const personal = cand("Personal", "owner");
  const support = cand("Soporte", "units");
  const ventas = cand("Ventas", "people");
  const company = cand("Company", "company");
  const all = [company, support, ventas, personal, work];

  it.each([
    ["Personal", personal],
    ["Soporte", support],
    ["Ventas", ventas],
    ["Company", company],
  ])("the label %s names its account over the default and the shared rank", (label, expected) => {
    expect(chosen(pickAccount({ candidates: all, requestedLabel: label }))).toBe(expected.accountId);
  });

  it.each(["  personal ", "PERSONAL", "Pérsonal", "Personal"])(
    "matching is NFKD and case-insensitive (%j)",
    (label) => {
      expect(chosen(pickAccount({ candidates: all, requestedLabel: label }))).toBe(personal.accountId);
    },
  );

  it.each(["default", "Default", " DEFAULT ", "Défault"])(
    "%j is reserved: the person's own default",
    (label) => {
      const sharedNamedDefault = { ...cand("x", "company"), label: "Default", labelKey: "default" };
      expect(chosen(pickAccount({ candidates: [sharedNamedDefault, ...all], requestedLabel: label }))).toBe(
        work.accountId,
      );
    },
  );

  it('"default" without an own default refuses account_not_found (never a shared account)', () => {
    expect(pickAccount({ candidates: [company, support], requestedLabel: "default" })).toMatchObject({
      refused: "account_not_found",
    });
  });

  it("an own account wins over a shared account with the same label", () => {
    const ownSupport = cand("Soporte", "owner");
    expect(chosen(pickAccount({ candidates: [support, ownSupport, work], requestedLabel: "soporte" }))).toBe(
      ownSupport.accountId,
    );
  });

  it("among shared accounts with the same label, the most specific answers", () => {
    const deep = cand("Ops", "units", { rank: 103 });
    const shallow = cand("Ops", "units", { rank: 101 });
    const wide = cand("Ops", "company");
    expect(chosen(pickAccount({ candidates: [wide, shallow, deep], requestedLabel: "Ops" }))).toBe(
      deep.accountId,
    );
  });

  it("an invisible character never matches (no spoofed default or label)", () => {
    expect(pickAccount({ candidates: all, requestedLabel: "Default​" })).toMatchObject({
      refused: "account_not_found",
    });
    expect(pickAccount({ candidates: all, requestedLabel: "Per​sonal" })).toMatchObject({
      refused: "account_not_found",
    });
  });

  it("no match refuses account_not_found with own labels first, then shared by rank, at most 5", () => {
    const pick = pickAccount({ candidates: all, requestedLabel: "Missing" });
    expect(pick).toEqual({
      refused: "account_not_found",
      accounts: ["Personal", "Work", "Ventas", "Soporte", "Company"],
    });
  });

  it("the label wins over the server's ask rule", () => {
    expect(chosen(pickAccount({ candidates: all, requestedLabel: "Personal", accountChoice: "ask" }))).toBe(
      personal.accountId,
    );
  });
});

describe("pickAccount: the server's ask rule (step 3)", () => {
  const work = cand("Work", "owner", { isDefault: true });
  const personal = cand("Personal", "owner");
  const company = cand("Company", "company");

  it("more than one own account and no label or binding refuses account_choice_required with own labels", () => {
    expect(pickAccount({ candidates: [company, work, personal], accountChoice: "ask" })).toEqual({
      refused: "account_choice_required",
      accounts: ["Personal", "Work"],
    });
  });

  it("one own account is used without asking", () => {
    expect(chosen(pickAccount({ candidates: [company, work], accountChoice: "ask" }))).toBe(work.accountId);
  });

  it('accountChoice "default" uses the default', () => {
    expect(chosen(pickAccount({ candidates: [company, work, personal], accountChoice: "default" }))).toBe(
      work.accountId,
    );
  });
});

describe("pickAccount: own default, then the most specific shared account (steps 4-5)", () => {
  it("the person's own default wins over every shared account", () => {
    const work = cand("Work", "owner", { isDefault: true });
    const people = cand("Named", "people");
    expect(chosen(pickAccount({ candidates: [people, work] }))).toBe(work.accountId);
  });

  it("only an own account can be a default (R-05): a shared row flagged default is ranked like any shared row", () => {
    const flagged = cand("Company", "company", { isDefault: true });
    const team = cand("Soporte", "units");
    expect(chosen(pickAccount({ candidates: [flagged, team] }))).toBe(team.accountId);
  });

  it("own accounts without a default and no shared account refuse account_not_found", () => {
    const personal = cand("Personal", "owner");
    expect(pickAccount({ candidates: [personal] })).toEqual({
      refused: "account_not_found",
      accounts: ["Personal"],
    });
  });

  it("own accounts without a default fall through to the shared rank", () => {
    const personal = cand("Personal", "owner");
    const company = cand("Company", "company");
    expect(chosen(pickAccount({ candidates: [personal, company] }))).toBe(company.accountId);
  });

  it.each([
    ["people over units", ["people", 1000], ["units", 105]],
    ["deepest unit over a shallower one", ["units", 103], ["units", 101]],
    ["a unit over the company", ["units", 100], ["company", 0]],
    ["people over the company", ["people", 1000], ["company", 0]],
  ] as const)("%s", (_name, [winKind, winRank], [loseKind, loseRank]) => {
    const win = cand("Winner", winKind, { rank: winRank });
    const lose = cand("Loser", loseKind, { rank: loseRank });
    expect(chosen(pickAccount({ candidates: [lose, win] }))).toBe(win.accountId);
    expect(chosen(pickAccount({ candidates: [win, lose] }))).toBe(win.accountId);
  });

  it("two candidates at the top shared rank refuse account_choice_required with their labels", () => {
    const a = cand("Soporte", "units", { rank: 102 });
    const b = cand("Ventas", "units", { rank: 102 });
    const c = cand("Company", "company");
    expect(pickAccount({ candidates: [c, b, a] })).toEqual({
      refused: "account_choice_required",
      accounts: ["Soporte", "Ventas"],
    });
  });

  it("a tie names every account (ADR-0191)", () => {
    const tied = ["F", "E", "D", "C", "B", "A", "G"].map((l) => cand(l, "people"));
    const pick = pickAccount({ candidates: tied });
    expect(pick).toEqual({
      refused: "account_choice_required",
      accounts: ["A", "B", "C", "D", "E", "F", "G"],
    });
    expect(accountChoiceTie({ candidates: tied })).toHaveLength(7);
  });

  it("ADR-0191: twenty own accounts hide no shared one, and each is reached by the name it is listed with", () => {
    const own = Array.from({ length: 20 }, (_, i) => cand(`own ${i}`, "owner", { isDefault: i === 0 }));
    const shared = [
      cand("info@shop.test", "units"),
      cand("hello@shop.test", "company"),
      // Called like one of the person's own: the plain name is theirs, and this one says it is the shared one.
      cand("OWN 3", "people"),
    ];
    const candidates = [...own, ...shared];
    const pick = pickAccount({ candidates, mustName: true });
    expect(pick).toMatchObject({ refused: "account_choice_required", nameIt: true });
    const names = "refused" in pick ? pick.accounts : [];
    expect(names).toHaveLength(23);
    expect(names).toEqual(expect.arrayContaining(["info@shop.test", "hello@shop.test", "OWN 3 (shared)"]));
    const reached = names.map((requestedLabel) => chosen(pickAccount({ candidates, requestedLabel })));
    expect(new Set(reached)).toEqual(new Set(candidates.map((c) => c.accountId)));
    expect(chosen(pickAccount({ candidates, requestedLabel: "own 3" }))).toBe(own[3]?.accountId);
  });

  it("ADR-0191: a made name never reaches an account called exactly so", () => {
    const mine = cand("Info", "owner", { isDefault: true });
    const shared = [cand("info", "units"), cand("info", "company"), cand("Info (shared)", "people")];
    const candidates = [mine, ...shared];
    const names = accountCallNames(candidates);
    expect(new Set([...names.values()].map((n) => n.toLowerCase())).size).toBe(4);
    expect(names.get(shared[2]?.accountId ?? "")).toBe("Info (shared)");
    for (const [id, requestedLabel] of names)
      expect(chosen(pickAccount({ candidates, requestedLabel }))).toBe(id);
    // The same names whatever order they come in.
    expect(accountCallNames([...candidates].reverse())).toEqual(names);
    // The order is the caller's (own first, then the most specific): a list of names shown to a model keeps it.
    for (const given of [candidates, [...candidates].reverse()])
      expect([...accountCallNames(given).keys()]).toEqual(given.map((c) => c.accountId));
    // Two long names cut to the same text stay apart.
    const long = "a".repeat(60);
    const cut = [cand(long, "owner"), cand(long, "units"), cand(long, "company")];
    const cutNames = [...accountCallNames(cut).values()];
    expect(new Set(cutNames).size).toBe(3);
    expect(cutNames.every((n) => n.length <= 60)).toBe(true);
  });

  it("no candidates means no account", () => {
    expect(pickAccount({ candidates: [] })).toEqual({ none: true });
  });

  it("a plain candidate list (the plan 01 call shape) applies the same order", () => {
    const team = cand("Soporte", "units");
    const company = cand("Company", "company");
    expect(chosen(pickAccount([company, team]))).toBe(team.accountId);
    expect(pickAccount([])).toEqual({ none: true });
  });
});

describe("pickAccount: an account that needs reconnecting is still the pick", () => {
  it("the most specific shared account is returned even when a broader one is connected", () => {
    const team = cand("Soporte", "units", { status: "needs_reconnect" });
    const company = cand("Company", "company");
    const pick = pickAccount({ candidates: [company, team] });
    expect(chosen(pick)).toBe(team.accountId);
    expect("account" in pick && pick.account.status).toBe("needs_reconnect");
  });

  it("an own default that needs reconnecting is never replaced by a shared account", () => {
    const work = cand("Work", "owner", { isDefault: true, status: "needs_reconnect" });
    const company = cand("Company", "company");
    expect(chosen(pickAccount({ candidates: [company, work] }))).toBe(work.accountId);
  });

  it("a named, a bound and a bot account that need reconnecting are returned as chosen", () => {
    const bot = cand("Bot", "bot", { status: "needs_reconnect" });
    const personal = cand("Personal", "owner", { status: "needs_reconnect" });
    const work = cand("Work", "owner", { isDefault: true });
    expect(chosen(pickAccount({ candidates: [bot, work] }))).toBe(bot.accountId);
    expect(chosen(pickAccount({ candidates: [work, personal], requestedLabel: "Personal" }))).toBe(
      personal.accountId,
    );
    expect(chosen(pickAccount({ candidates: [work, personal], boundAccountId: personal.accountId }))).toBe(
      personal.accountId,
    );
  });
});

describe("pickAccount: properties", () => {
  const kind = fc.constantFrom<ConnectorAccountAudienceKind>("owner", "people", "units", "company", "bot");
  const candidate = fc
    .record({
      label: fc.constantFrom("Work", "Personal", "Soporte", "Ventas", "Company", "Ops", "Default"),
      kind,
      depth: fc.integer({ min: 0, max: 4 }),
      isDefault: fc.boolean(),
      reconnect: fc.boolean(),
      legacyOrg: fc.boolean(),
    })
    .map((r) =>
      cand(r.label, r.kind, {
        rank: r.kind === "units" ? 100 + r.depth : RANK[r.kind],
        isDefault: r.kind === "owner" && r.isDefault,
        status: r.reconnect ? "needs_reconnect" : "connected",
        legacyOrg: r.kind === "company" && r.legacyOrg,
      }),
    );
  const input = fc.record({
    candidates: fc.array(candidate, { maxLength: 9 }),
    requestedLabel: fc.option(fc.constantFrom("Work", "personal", "default", "SOPORTE", "Missing", "Ops"), {
      nil: undefined,
    }),
    bound: fc.option(fc.option(fc.integer({ min: -1, max: 9 }), { nil: null }), { nil: undefined }),
    accountChoice: fc.option(fc.constantFrom("default" as const, "ask" as const), { nil: undefined }),
  });

  it("the result is an input candidate, a refusal from the wire list with names that reach a candidate, or none", () => {
    fc.assert(
      fc.property(input, ({ candidates, requestedLabel, bound, accountChoice }) => {
        const boundAccountId =
          bound === undefined || bound === null
            ? bound
            : (candidates[bound]?.accountId ?? "00000000-0000-4000-8000-ffffffffffff");
        const pick = pickAccount({ candidates, requestedLabel, boundAccountId, accountChoice });
        if ("account" in pick) {
          expect(candidates).toContain(pick.account);
        } else if ("refused" in pick) {
          expect(CONNECTOR_ACCOUNT_REFUSAL_CODES).toContain(pick.refused);
          const labels = new Set(accountCallNames(candidates).values());
          for (const l of pick.accounts) expect(labels.has(l)).toBe(true);
        } else {
          expect(pick).toEqual({ none: true });
          expect(candidates).toHaveLength(0);
        }
      }),
      { numRuns: 500 },
    );
  });

  it("a bot candidate is always the answer unless a label was named", () => {
    fc.assert(
      fc.property(input, ({ candidates, accountChoice }) => {
        const bot = candidates.find((c) => c.audienceKind === "bot");
        fc.pre(bot !== undefined);
        const pick = pickAccount({ candidates, accountChoice });
        expect("account" in pick && pick.account.audienceKind).toBe("bot");
      }),
    );
  });
});

/**
 * 07.41-22 (R-06): a person's choice on an account-choice card (`chosenAccountId`) only settles a tie `pickAccount` would
 * otherwise refuse (steps 3 and 5), and only when the chosen account is one of the tied candidates. It never beats a
 * bot's fixed account, a bound account, a named label, the person's own default or a more specific shared account, and a
 * choice that is no longer a candidate is ignored. `accountChoiceTie` names the candidates the card may offer.
 */
describe("pickAccount: a person's stored choice settles a tie only (07.41-22)", () => {
  const soporte = cand("soporte@", "units", { rank: 101 });
  const info = cand("info@", "units", { rank: 101 });
  const ventas = cand("ventas@", "units", { rank: 101 });
  const company = cand("Company", "company");

  it("a tie at the top shared rank is settled by the chosen tied account", () => {
    expect(
      chosen(pickAccount({ candidates: [company, soporte, info, ventas], chosenAccountId: info.accountId })),
    ).toBe(info.accountId);
  });

  it("the ask rule's own-account tie is settled by the chosen own account", () => {
    const work = cand("Work", "owner", { isDefault: true });
    const personal = cand("Personal", "owner");
    expect(
      chosen(
        pickAccount({
          candidates: [work, personal],
          accountChoice: "ask",
          chosenAccountId: personal.accountId,
        }),
      ),
    ).toBe(personal.accountId);
  });

  it("a choice that is not one of the tied candidates is ignored (the tie refuses again)", () => {
    const gone = "00000000-0000-4000-8000-0000000000ff";
    expect(pickAccount({ candidates: [soporte, info], chosenAccountId: gone })).toEqual({
      refused: "account_choice_required",
      accounts: ["info@", "soporte@"],
    });
    // A candidate below the top rank is not in the tie either.
    expect(pickAccount({ candidates: [soporte, info, company], chosenAccountId: company.accountId })).toEqual(
      {
        refused: "account_choice_required",
        accounts: ["info@", "soporte@"],
      },
    );
  });

  it("never beats a named label, a bound account, the own default, a more specific account or a bot", () => {
    const own = cand("Mine", "owner", { isDefault: true });
    const people = cand("Named", "people");
    const bot = cand("Bot inbox", "bot");
    const choice = { chosenAccountId: soporte.accountId };
    expect(chosen(pickAccount({ candidates: [soporte, info], requestedLabel: "info@", ...choice }))).toBe(
      info.accountId,
    );
    expect(
      chosen(pickAccount({ candidates: [soporte, info], boundAccountId: info.accountId, ...choice })),
    ).toBe(info.accountId);
    expect(chosen(pickAccount({ candidates: [soporte, info, own], ...choice }))).toBe(own.accountId);
    expect(chosen(pickAccount({ candidates: [soporte, info, people], ...choice }))).toBe(people.accountId);
    expect(chosen(pickAccount({ candidates: [soporte, info, bot], ...choice }))).toBe(bot.accountId);
  });

  it("without a tie the choice changes nothing", () => {
    expect(chosen(pickAccount({ candidates: [soporte, company], chosenAccountId: company.accountId }))).toBe(
      soporte.accountId,
    );
  });
});

describe("accountChoiceTie: the candidates a choice card may offer (07.41-22)", () => {
  it("is exactly the tied candidates behind the refusal's labels, in the same order", () => {
    const a = cand("Soporte", "units", { rank: 102 });
    const b = cand("Ventas", "units", { rank: 102 });
    const c = cand("Company", "company");
    const input = { candidates: [c, b, a] };
    expect(accountChoiceTie(input)).toEqual([a, b]);
    const pick = pickAccount(input);
    expect("refused" in pick && pick.accounts).toEqual(accountChoiceTie(input).map((x) => x.label));
  });

  it("is every one of the person's own accounts under the ask rule", () => {
    const own = ["F", "E", "D", "C", "B", "A"].map((l) => cand(l, "owner"));
    expect(accountChoiceTie({ candidates: own, accountChoice: "ask" }).map((x) => x.label)).toEqual([
      "A",
      "B",
      "C",
      "D",
      "E",
      "F",
    ]);
  });

  it("is empty whenever pickAccount does not refuse account_choice_required", () => {
    const soporte = cand("soporte@", "units", { rank: 101 });
    const info = cand("info@", "units", { rank: 101 });
    expect(accountChoiceTie({ candidates: [soporte] })).toEqual([]);
    expect(accountChoiceTie({ candidates: [soporte, info], requestedLabel: "nobody" })).toEqual([]);
    expect(accountChoiceTie({ candidates: [soporte, info], chosenAccountId: info.accountId })).toEqual([]);
    expect(accountChoiceTie({ candidates: [] })).toEqual([]);
  });
});

/** ADR-0166: a change never goes out from an account nobody named; the model names one and calls again. */
describe("pickAccount: a call that changes something (mustName)", () => {
  const studio = cand("studio@shop.test", "owner", { isDefault: true });
  const personal = cand("personal", "owner", { address: "ana@outlook.test" });
  const company = cand("Company", "company");

  it("refuses with the names when several accounts could be meant, the default included", () => {
    expect(pickAccount({ candidates: [studio, personal], mustName: true })).toEqual({
      refused: "account_choice_required",
      accounts: ["personal", "studio@shop.test"],
      nameIt: true,
    });
    expect(pickAccount({ candidates: [studio, company], mustName: true })).toMatchObject({ nameIt: true });
  });

  it("counts an account that must sign in again: it may be the one the person means", () => {
    const expired = { ...personal, status: "needs_reconnect" as const };
    expect(pickAccount({ candidates: [studio, expired], mustName: true })).toMatchObject({ nameIt: true });
  });

  it("needs no name with one account, for a bound approval or once the person chose", () => {
    expect(chosen(pickAccount({ candidates: [studio], mustName: true }))).toBe(studio.accountId);
    const all = [studio, personal];
    expect(chosen(pickAccount({ candidates: all, boundAccountId: personal.accountId, mustName: true }))).toBe(
      personal.accountId,
    );
    expect(
      chosen(pickAccount({ candidates: all, chosenAccountId: personal.accountId, mustName: true })),
    ).toBe(personal.accountId);
  });

  it("a read keeps the default", () => {
    expect(chosen(pickAccount({ candidates: [studio, personal] }))).toBe(studio.accountId);
  });

  it.each(["ana@outlook.test", " Ana@Outlook.test "])(
    "finds an own account by its address (%s)",
    (address) => {
      expect(chosen(pickAccount({ candidates: [studio, personal], requestedLabel: address }))).toBe(
        personal.accountId,
      );
    },
  );

  it("the same mailbox connected twice is a tie, never the first one found", () => {
    const twice = cand("work", "owner", { address: "ana@outlook.test" });
    expect(pickAccount({ candidates: [personal, twice], requestedLabel: "ana@outlook.test" })).toMatchObject({
      refused: "account_choice_required",
      accounts: ["personal", "work"],
    });
  });
});
