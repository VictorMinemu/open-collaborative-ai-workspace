import { describe, expect, it } from "vitest";
import { fill, PERSONAL_WA_COPY } from "./personal-copy";

/**
 * Phase 34 (D-06, UI-SPEC "Copywriting Contract", W6): every word of the personal WhatsApp surfaces, once in Spanish and
 * once in English. Both languages carry the same keys and the same `{placeholders}`, no value is empty or shouts, no
 * value holds anything that looks like a phone number, and the fixed D-06 risk copy states every point in both.
 */

const LANGS = ["es", "en"] as const;
const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe("PERSONAL_WA_COPY, the ES/EN copy contract", () => {
  it("has exactly the same keys in Spanish and English", () => {
    const es = Object.keys(PERSONAL_WA_COPY.es).sort();
    const en = Object.keys(PERSONAL_WA_COPY.en).sort();
    expect(es).toEqual(en);
    expect(es.length).toBeGreaterThan(100);
  });

  it("groups every key under a surface prefix", () => {
    const prefixes = ["card.", "flow.", "picker.", "page.", "followUps.", "send.", "admin.", "risk."];
    for (const key of Object.keys(PERSONAL_WA_COPY.en)) {
      expect(
        prefixes.some((p) => key.startsWith(p)),
        key,
      ).toBe(true);
    }
  });

  it("has no empty value, no exclamation mark and no doubled space", () => {
    for (const lang of LANGS) {
      for (const [key, value] of Object.entries(PERSONAL_WA_COPY[lang])) {
        expect(value.trim(), `${lang} ${key}`).not.toBe("");
        expect(value, `${lang} ${key}`).not.toMatch(/[!¡]/);
        expect(value, `${lang} ${key}`).not.toMatch(/ {2}/);
      }
    }
  });

  it("uses the same placeholders in both languages", () => {
    for (const [key, es] of Object.entries(PERSONAL_WA_COPY.es)) {
      const en = PERSONAL_WA_COPY.en[key as keyof typeof PERSONAL_WA_COPY.en];
      expect(placeholders(es), key).toEqual(placeholders(en));
    }
  });

  it("holds no phone-number-like run of 7 or more digits", () => {
    for (const lang of LANGS) {
      for (const [key, value] of Object.entries(PERSONAL_WA_COPY[lang])) {
        expect(value, `${lang} ${key}`).not.toMatch(/\d{7,}/);
        // Only the input's placeholder may read as a number once spaced out, and only as a reserved fictional one.
        if (key === "flow.numberPlaceholder") continue;
        expect(value.replace(/[\s\-.()]/g, ""), `${lang} ${key}`).not.toMatch(/\d{7,}/);
      }
    }
    expect(PERSONAL_WA_COPY.es["flow.numberPlaceholder"]).toBe("+34 600 000 000");
    expect(PERSONAL_WA_COPY.en["flow.numberPlaceholder"]).toBe("+44 7700 900123");
  });
});

describe("the D-06 risk copy (fixed, both languages)", () => {
  const card = (lang: (typeof LANGS)[number]) =>
    `${PERSONAL_WA_COPY[lang]["risk.unofficial"]} ${PERSONAL_WA_COPY[lang]["risk.privacy"]}`;

  it("says the connection is unofficial WhatsApp Web, that the number may be restricted and that reading is safer", () => {
    expect(card("es")).toMatch(/conexión no oficial de WhatsApp Web/);
    expect(card("es")).toMatch(/WhatsApp puede restringir tu número/);
    expect(card("es")).toMatch(/solo leer es menos arriesgado que enviar/);
    expect(card("en")).toMatch(/unofficial WhatsApp Web connection/);
    expect(card("en")).toMatch(/WhatsApp may restrict your number/);
    expect(card("en")).toMatch(/reading only is lower risk than sending/);
  });

  it("says other people's messages are processed, deleted after the retention and never reach memory", () => {
    expect(card("es")).toMatch(
      /mensajes de otras personas en los chats que permitas se procesan para ayudarte/,
    );
    expect(card("es")).toMatch(/Los mensajes guardados se borran cuando pasa el tiempo que elijas/);
    expect(card("es")).toMatch(/nunca pasan a la memoria/);
    expect(card("en")).toMatch(/Messages from other people in the chats you allow are processed to help you/);
    expect(card("en")).toMatch(/Stored messages are deleted after the retention you choose/);
    expect(card("en")).toMatch(/raw messages never reach memory/);
  });

  it("never promises that nothing is kept: the chats a follow-up opens are the member's own and stay", () => {
    for (const lang of LANGS) {
      expect(PERSONAL_WA_COPY[lang]["risk.privacy"]).not.toMatch(/Nothing is kept|Nada se guarda/);
      expect(PERSONAL_WA_COPY[lang]["page.disconnectBody"]).not.toMatch(/Nothing is kept|Nada se guarda/);
    }
    expect(PERSONAL_WA_COPY.en["risk.privacy"]).toMatch(
      /Chats your follow-ups open are your own work and are not deleted automatically\./,
    );
    expect(PERSONAL_WA_COPY.es["risk.privacy"]).toMatch(
      /Los chats que abren tus seguimientos son tu trabajo y no se borran solos\./,
    );
    expect(PERSONAL_WA_COPY.en["page.disconnectBody"]).toMatch(
      /Your follow-ups are paused\. The chats they opened stay: they're your own work\./,
    );
    expect(PERSONAL_WA_COPY.es["page.disconnectBody"]).toMatch(
      /Tus seguimientos quedan en pausa\. Los chats que abrieron se quedan: son tu trabajo\./,
    );
  });

  it("gives the admin the same unofficial-connection warning", () => {
    expect(PERSONAL_WA_COPY.es["risk.admin"]).toMatch(
      /no oficial de WhatsApp Web.*restringir.*menos arriesgado/,
    );
    expect(PERSONAL_WA_COPY.en["risk.admin"]).toMatch(/unofficial WhatsApp Web.*restrict.*lower risk/);
  });

  it("keeps the UI-SPEC wording verbatim", () => {
    expect(PERSONAL_WA_COPY.es["risk.unofficial"]).toBe(
      "Usa una conexión no oficial de WhatsApp Web. WhatsApp puede restringir tu número; solo leer es menos arriesgado que enviar.",
    );
    expect(PERSONAL_WA_COPY.en["risk.privacy"]).toBe(
      "Messages from other people in the chats you allow are processed to help you. Stored messages are deleted after the retention you choose, and raw messages never reach memory. Chats your follow-ups open are your own work and are not deleted automatically. While you link, the messages WhatsApp sends from chats you have not chosen yet wait only in the connection's memory, never saved, and are gone when it closes; if you choose one of those chats before then, its messages are kept.",
    );
    expect(PERSONAL_WA_COPY.es["card.cta"]).toBe("Conectar mi WhatsApp");
    expect(PERSONAL_WA_COPY.en["send.summary"]).toBe("WhatsApp draft to review");
  });
});

describe("fill", () => {
  it("replaces only the named tokens it is given", () => {
    expect(fill("Hasta {days} días, {retention} como máximo.", { days: 14 })).toBe(
      "Hasta 14 días, {retention} como máximo.",
    );
    expect(fill(PERSONAL_WA_COPY.en["card.done"], { n: 3, days: 14 })).toBe(
      "WhatsApp linked · 3 chats · 14 days of history",
    );
  });

  it("never re-reads a value as a template and ignores inherited keys", () => {
    expect(fill("{a} {b}", { a: "{b}", b: "x" })).toBe("{b} x");
    expect(fill("{toString}", {})).toBe("{toString}");
  });
});
