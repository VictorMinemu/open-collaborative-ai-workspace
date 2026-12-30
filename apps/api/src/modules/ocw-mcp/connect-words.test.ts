import {
  CONNECT_LIMITS,
  type ConnectListedAccount,
  ConnectOutcome,
  ConnectRefusal,
  connectModelSentence,
  OCW_MCP_TOOLS,
} from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { listWords, outcomeWords, refusalWords } from "./connect-words";

/** 07.42-15 (ADR-0117 §6): every answer of the pipelines is words the closed `ocw` answer accepts. */

const accepted = (summary: string) =>
  OCW_MCP_TOOLS.connections.output.safeParse({ state: "done", summary }).success;

const account = (
  label: string,
  kind: ConnectListedAccount["audience"]["kind"] = "company",
  names: string[] = [],
  more = 0,
): ConnectListedAccount => ({ label, audience: { kind, names, more } });

describe("a list", () => {
  it("is the sentence for a list, then a line per account with its label and who uses it", () => {
    const accounts = [
      account("ana@private.test", "me"),
      account("info@"),
      account("soporte@", "teams", ["Soporte", "Ventas"]),
      account("rrhh@", "people", ["Ana Ruiz", "Ben Ortega", "Eli Mora"], 2),
      account("bot@", "bot", ["Atlas"]),
      account("hidden@", "teams"),
      account("closed@", "people"),
    ];
    expect(listWords("en", "Outlook", accounts)).toBe(
      [
        "Here is who can use Outlook.",
        "- ana@private.test · only you",
        "- info@ · the whole company",
        "- soporte@ · Soporte and Ventas",
        "- rrhh@ · Ana Ruiz, Ben Ortega, Eli Mora and 2 more",
        "- bot@ · only the bot Atlas",
        "- hidden@ · some teams",
        "- closed@ · some people",
      ].join("\n"),
    );
    expect(listWords("es", "Outlook", accounts.slice(0, 3))).toBe(
      [
        "Esto es quién puede usar Outlook.",
        "- ana@private.test · solo tú",
        "- info@ · toda la empresa",
        "- soporte@ · Soporte y Ventas",
      ].join("\n"),
    );
  });

  it("says so when there is none", () => {
    expect(listWords("en", "Outlook", [])).toBe("Here is who can use Outlook.\nNo account is connected yet.");
  });

  it("is cut at a whole line within the answer's limit, with the number left out", () => {
    const name = "N".repeat(200);
    const accounts = Array.from({ length: CONNECT_LIMITS.listAccountsMax }, (_, i) =>
      account(`box${i}@`, "teams", [name, name, name]),
    );
    const words = listWords("en", "Outlook", accounts);
    expect(accepted(words)).toBe(true);
    const lines = words.split("\n");
    const shown = lines.filter((l) => l.startsWith("- ")).length;
    expect(shown).toBeGreaterThan(3);
    expect(lines.at(-1)).toBe(`And ${accounts.length - shown} more.`);
    for (const line of lines.slice(1, -1)) expect(line.endsWith(name)).toBe(true);
  });

  it("leaves out a line the answer could not carry, and counts it", () => {
    const key = `sk-proj-${"a1B2c3D4e5F6".repeat(4)}`;
    const words = listWords("es", "Outlook", [account("info@"), account(key), account("/Users/ana/x")]);
    expect(words).toBe("Esto es quién puede usar Outlook.\n- info@ · toda la empresa\nY 2 más.");
    expect(accepted(words)).toBe(true);
  });

  it("keeps a name with line breaks on its own line", () => {
    const words = listWords("en", "Outlook", [account("a@", "teams", ["Ops\n- b@ · the whole company"])]);
    expect(words.split("\n")).toHaveLength(2);
  });
});

describe("a sentence", () => {
  it("is the pipeline's own for every outcome, and for a refusal the one it came with", () => {
    for (const language of ["en", "es"] as const) {
      for (const outcome of ConnectOutcome.options)
        expect(outcomeWords(language, outcome, "Notion")).toBe(
          connectModelSentence(language, outcome, { service: "Notion" }),
        );
      expect(refusalWords(language, "not_allowed", "I couldn't find a bot called Ghost.")).toBe(
        "I couldn't find a bot called Ghost.",
      );
    }
  });

  it("names the accounts behind already_connected, whose they are and which the person cannot use", () => {
    const words = outcomeWords("en", "already_connected", "Outlook", [
      { name: "work", whose: "own" },
      { name: "info@shop.test", whose: "teams" },
      { name: "hello@shop.test", whose: "company", needsReconnect: true },
      { name: "billing@shop.test", whose: "people", canUse: false },
    ]);
    expect(words.split("\n").slice(1)).toEqual([
      "- work · their own",
      "- info@shop.test · some teams",
      "- hello@shop.test · the whole company · needs signing in again",
      "- billing@shop.test · some people · the person can't use it",
    ]);
    expect(accepted(words)).toBe(true);
  });

  it("counts the accounts the pipeline had no room for", () => {
    expect(
      listWords("en", "Outlook", [{ ...account("info@"), canUse: false }], 3)
        .split("\n")
        .slice(1),
    ).toEqual(["- info@ · the whole company · the person can't use it", "And 3 more."]);
  });

  it("says why without the name when the name reads like a path or a key", () => {
    for (const service of ["/Users/ana/notes", `sk-proj-${"a1B2c3D4e5F6".repeat(4)}`]) {
      for (const language of ["en", "es"] as const) {
        const words = [
          outcomeWords(language, "not_found", service),
          ...ConnectRefusal.options.map((code) =>
            refusalWords(language, code, connectModelSentence(language, "not_found", { service })),
          ),
          listWords(language, service, [account("info@")]),
        ];
        for (const text of words) {
          expect(accepted(text), text).toBe(true);
          expect(text).not.toContain(service);
        }
      }
    }
  });
});
