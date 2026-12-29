/**
 * 34 security review follow-up (ADR-0145 §8): the form in which two WhatsApp chat names are compared for the send
 * card's `same_name` warning. Two names a person would read as the same must give the same skeleton: compatibility
 * forms (NFKC), case (full folding, so "ß" meets "SS"), accents and other combining marks, invisible format
 * characters and runs of spaces are folded, and the common Cyrillic and Greek letters that look like Latin ones are
 * mapped through the small table below.
 *
 * This is deliberately NOT Unicode UTS #39 (confusables.txt, mixed-script detection, multi-character prototypes such
 * as "rn" for "m", digit look-alikes): that full table is out of scope here. The table is reviewed in this repository,
 * one character to one Latin letter, and only grows by review. A miss only loses a warning; it never allows a send.
 */
export const NAME_CONFUSABLES: Readonly<Record<string, string>> = Object.freeze({
  // Cyrillic, lowercase
  а: "a",
  е: "e",
  о: "o",
  р: "p",
  с: "c",
  у: "y",
  х: "x",
  і: "i",
  ј: "j",
  ѕ: "s",
  һ: "h",
  ԁ: "d",
  ԛ: "q",
  ԝ: "w",
  ӏ: "l",
  к: "k",
  // Cyrillic, uppercase (mapped before case folding: folded, most no longer look Latin)
  А: "a",
  В: "b",
  Е: "e",
  К: "k",
  М: "m",
  Н: "h",
  О: "o",
  Р: "p",
  С: "c",
  Т: "t",
  Х: "x",
  У: "y",
  І: "i",
  Ј: "j",
  Ѕ: "s",
  Ԁ: "d",
  Ԛ: "q",
  Ԝ: "w",
  Ӏ: "l",
  // Greek, lowercase
  α: "a",
  ο: "o",
  ρ: "p",
  ν: "v",
  ι: "i",
  κ: "k",
  υ: "u",
  χ: "x",
  // Greek, uppercase
  Α: "a",
  Β: "b",
  Ε: "e",
  Ζ: "z",
  Η: "h",
  Ι: "i",
  Κ: "k",
  Μ: "m",
  Ν: "n",
  Ο: "o",
  Ρ: "p",
  Τ: "t",
  Υ: "y",
  Χ: "x",
});

const mapped = (s: string) => Array.from(s, (ch) => NAME_CONFUSABLES[ch] ?? ch).join("");

/** The comparison form of a chat name (see above). Empty for a name with nothing visible left. */
export function nameSkeleton(name: string): string {
  const folded = mapped(name.normalize("NFKC")).toUpperCase().toLowerCase();
  return mapped(
    folded
      .normalize("NFD")
      .replace(/[\p{M}\p{Cf}]/gu, "")
      .normalize("NFC"),
  )
    .replace(/[\s\p{Z}]+/gu, " ")
    .trim();
}
