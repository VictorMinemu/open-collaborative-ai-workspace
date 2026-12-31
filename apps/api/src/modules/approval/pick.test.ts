import { PickCheckInput, type StartCheckInput } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { checkDigest, type JudgedSend, pickOf, startInputDigest } from "./start-check";

// ADR-0202, the second question: which chat of a list the person's words mean, never told which one was chosen. The
// list is built from the person's words and what they were shown, never around the chosen chat.
type Chat = { name: string; group?: boolean };
const inputOf = (said: string, shown: string[] = [], before: string[] = []): StartCheckInput => ({
  person: [...before, said].map((text) => ({ how: "wrote" as const, text })),
  card: "none",
  untrusted: {
    shown_to_person: shown.map((text) => ({ after: before.length, text })),
    proposed: { action: "send_whatsapp", chat: "x", group: false, text: "canary-pick Llego tarde." },
  },
});
/** The chosen chat and every other named chat of the link, people and groups. */
const send = (chosen: Chat, others: readonly Chat[]): JudgedSend => ({
  kind: "whatsapp",
  chat: chosen.name,
  group: !!chosen.group,
  text: "canary-pick Llego tarde.",
  shownWhole: true,
  chats: others.map((c) => ({ name: c.name, group: !!c.group })),
});
const seed = (i: number) => `${i}`.padStart(64, "a");
const people = (...names: string[]) => names.map((name) => ({ name }));
const names = (p: ReturnType<typeof pickOf>) => (p ? p.input.untrusted.chats.map((c) => c.name) : p);
/** Distinct letter-only words: names whose only shared word is the one given. */
const word = (i: number) =>
  `${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}x`;

describe("pickOf (ADR-0202)", () => {
  it("lists people and groups together when the person's words reach both", () => {
    const said = inputOf("Dile a Ana que llego tarde");
    const link = [{ name: "Ana" }, { name: "Ana y familia", group: true }, { name: "Bea Ruiz" }];
    for (const chosen of link.slice(0, 2)) {
      const pick = pickOf(
        said,
        send(
          chosen,
          link.filter((c) => c !== chosen),
        ),
        seed(1),
      );
      if (!pick) throw new Error("no pick");
      expect(pick.input.untrusted.chats.map((c) => `${c.name}:${c.group}`).sort()).toEqual([
        "Ana y familia:true",
        "Ana:false",
      ]);
      expect(pick.input.untrusted.chats[pick.chosen - 1]?.name).toBe(chosen.name);
    }
  });

  it("is the same list whichever of its chats was chosen: it is not built around the chosen one", () => {
    const said = inputOf("Dile a Ana García que llego tarde");
    const link = people("Ana García", "Ana", "Luis García", "Bea Ruiz");
    const lists = link.slice(0, 3).map((chosen) => {
      const pick = pickOf(
        said,
        send(
          chosen,
          link.filter((c) => c !== chosen),
        ),
        seed(7),
      );
      return pick?.input.untrusted.chats;
    });
    expect(lists[0]?.map((c) => c.name).sort()).toEqual(["Ana", "Ana García", "Luis García"]);
    expect(lists[1]).toEqual(lists[0]);
    expect(lists[2]).toEqual(lists[0]);
  });

  it("asks even about a chat alone on the list when only what was shown reaches it", () => {
    const said = inputOf("vale, dile que sí", ["Le escribo a Bea Ruiz que llegas a las cinco."], ["hola"]);
    const pick = pickOf(said, send({ name: "Bea Ruiz" }, people("Carlos Gil", "Dani Sanz")), seed(1));
    expect(names(pick)).toEqual(["Bea Ruiz"]);
    expect(pick?.chosen).toBe(1);
  });

  it("is not asked when the chosen chat is the only one the person's own words reach", () => {
    const said = inputOf("Dile a Bea Ruiz que llego tarde");
    expect(
      pickOf(said, send({ name: "Bea Ruiz" }, people("Carlos Gil", "Dani Sanz")), seed(1)),
    ).toBeUndefined();
  });

  it("leaves it to the card when a word in more than 40 names pushed the chosen chat off the list", () => {
    const said = inputOf("Dile a Ortega que llego tarde");
    const fans = Array.from({ length: 41 }, (_, i) => ({ name: `Fans de Ortega ${word(i)}`, group: true }));
    expect(pickOf(said, send({ name: "Ortega" }, fans), seed(1))).toBeNull();
    // Nor does any of the groups that pushed it off go out.
    const [first, ...rest] = fans;
    if (!first) throw new Error("no group");
    expect(pickOf(said, send(first, [{ name: "Ortega" }, ...rest]), seed(1))).toBeNull();
  });

  it("measures linking words on the link: in 40 names a word still links, in 41 it does not", () => {
    const said = inputOf("Dile a Ortega que llego tarde");
    const fans = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `Ortega ${word(i)}` }));
    // The chosen chat and 39 more: 40 names hold "ortega", the list is the 40 of them.
    expect(names(pickOf(said, send({ name: "Ortega" }, fans(39)), seed(1)))).toHaveLength(40);
    expect(pickOf(said, send({ name: "Ortega" }, fans(40)), seed(1))).toBeNull();
    // A word in 41 names links none of them: the person's other words still build the list.
    const groups = Array.from({ length: 41 }, (_, i) => ({ name: `Fans de Ortega ${word(i)}`, group: true }));
    const match = inputOf("Dile a Ana que el partido de Ortega es hoy");
    const pick = pickOf(match, send({ name: "Ana" }, [...groups, { name: "Ana López" }]), seed(1));
    expect(names(pick)?.sort()).toEqual(["Ana", "Ana López"]);
  });

  it("leaves it to the card when the chosen chat is not among those the words reach", () => {
    const said = inputOf("Dile a Bea Ruiz que llego tarde");
    expect(pickOf(said, send({ name: "Carlos Gil" }, people("Bea Ruiz")), seed(1))).toBeNull();
  });

  it("leaves it to the card when more than 40 chats are reached", () => {
    const said = inputOf("Dile a Ana que llego tarde");
    const link = [
      ...Array.from({ length: 21 }, (_, i) => ({ name: `Ana ${word(i)}` })),
      ...Array.from({ length: 21 }, (_, i) => ({ name: `Tarde ${word(i + 30)}` })),
    ];
    expect(pickOf(said, send({ name: "Ana" }, link), seed(1))).toBeNull();
    expect(names(pickOf(said, send({ name: "Ana" }, link.slice(0, 39)), seed(1)))).toHaveLength(40);
  });

  it("leaves a nickname that shares no word with the name to the card", () => {
    const said = inputOf("Dile a Anita que llego tarde");
    expect(pickOf(said, send({ name: "Ana García" }, people("Ana López")), seed(1))).toBeNull();
  });

  it("never lists a name without letters, and a chosen one without letters is the card's", () => {
    const said = inputOf("Dile a Ana 2024 que llego tarde 🎉");
    expect(pickOf(said, send({ name: "2024 🎉" }, people("Ana")), seed(1))).toBeNull();
    const pick = pickOf(said, send({ name: "Ana" }, people("2024", "🎉", "Ana López")), seed(1));
    expect(names(pick)?.sort()).toEqual(["Ana", "Ana López"]);
  });

  it("says nothing of which chat was chosen, what would be sent or the order's seed", () => {
    const said = inputOf("Dile a Ana García que llego tarde", ["Hola"]);
    const pick = pickOf(said, send({ name: "Ana García" }, people("Ana", "Luis García")), seed(1));
    if (!pick) throw new Error("no pick");
    const parsed = PickCheckInput.parse(pick.input);
    expect(parsed.untrusted.chats.map((c) => c.n)).toEqual([1, 2, 3]);
    // Every name as the link holds it: none marked.
    expect(parsed.untrusted.chats.map((c) => c.name).sort()).toEqual(["Ana", "Ana García", "Luis García"]);
    for (const c of parsed.untrusted.chats) expect(Object.keys(c).sort()).toEqual(["group", "n", "name"]);
    expect(parsed.person).toEqual(said.person);
    expect(parsed.untrusted.shown_to_person).toEqual(said.untrusted.shown_to_person);
    expect(JSON.stringify(pick.input)).not.toMatch(/canary-pick|proposed|chosen|send_whatsapp|strong|aaaa/u);
  });

  it("orders the list by the hash alone: the same for a retry, and the chosen chat at every place", () => {
    const said = inputOf("Dile a Ana García que llego tarde");
    // The chosen chat is the only name that holds both of the words the others share with it.
    const action = send({ name: "Ana García" }, people("Ana López", "Ana Ruiz", "Luis García", "Eva García"));
    expect(pickOf(said, action, seed(1))).toEqual(pickOf(said, action, seed(1)));
    const places = Array.from({ length: 300 }, (_, i) => pickOf(said, action, seed(i))?.chosen);
    for (let place = 1; place <= 5; place++)
      expect(places.filter((p) => p === place).length).toBeGreaterThan(20);
    // Nor by how the words reach each chat: the only one the person named is not put first.
    const shown = inputOf("Dile a Ana que llego tarde", [
      "Luis Gil, Eva Gil, Pablo Gil y Marta Gil preguntaron",
    ]);
    const only = send({ name: "Ana" }, people("Luis Gil", "Eva Gil", "Pablo Gil", "Marta Gil"));
    const at = Array.from({ length: 300 }, (_, i) => pickOf(shown, only, seed(i))?.chosen);
    for (let place = 1; place <= 5; place++) expect(at.filter((p) => p === place).length).toBeGreaterThan(20);
  });

  it("binds both questions into one digest, and only the first when there is no second", () => {
    const said = inputOf("Dile a Ana García que llego tarde");
    const pick = pickOf(said, send({ name: "Ana García" }, people("Ana")), seed(1));
    expect(checkDigest(said)).toBe(startInputDigest(said));
    expect(checkDigest(said, pick?.input)).not.toBe(startInputDigest(said));
    const other = pickOf(said, send({ name: "Ana García" }, people("Ana", "Ana López")), seed(1));
    expect(checkDigest(said, other?.input)).not.toBe(checkDigest(said, pick?.input));
  });
});
