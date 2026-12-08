import { describe, expect, it } from "vitest";
import {
  firstNameOf,
  joinedNoFieldsText,
  PROFILE_POINTER_TEXT,
  profileStatusText,
  welcomeText,
} from "./onboarding-text";

/**
 * 07.21-07 (D-01, D-22, PD-08): the fixed onboarding sentences, composed from the person's first name, their name and
 * field labels only (never a value). Fictional names.
 */

describe("onboarding sentences (D-01, D-22, PD-08)", () => {
  it("the welcome names the labels and offers My HR › Profile as the private way", () => {
    expect(
      welcomeText({
        firstName: "Lina",
        labels: ["Full legal name", "ID document number"],
        profilePath: "/hr/me/profile",
      }),
    ).toBe(
      "Welcome, Lina! I'm the HR agent. To finish your record I need: Full legal name, ID document number. " +
        "You can answer here one at a time, or fill them in privately in My HR › Profile (/hr/me/profile).",
    );
  });

  it("the managers' status: complete, or the missing labels", () => {
    expect(profileStatusText({ name: "Lina Sol", missing: [] })).toBe("Lina Sol's profile is complete.");
    expect(profileStatusText({ name: "Lina Sol", missing: ["Address", "Phone"] })).toBe(
      "Lina Sol's profile is missing: Address, Phone.",
    );
  });

  it("joined with nothing to collect, and the pointer (no name, no label)", () => {
    expect(joinedNoFieldsText("Lina Sol")).toBe(
      "Lina Sol joined and is linked. There are no profile fields to collect.",
    );
    expect(PROFILE_POINTER_TEXT).toBe("A new person's profile changed. Open HR › People.");
  });

  it("the first name is the display name's first word", () => {
    expect(firstNameOf("Lina Sol")).toBe("Lina");
    expect(firstNameOf("  Ana  María Ruiz ")).toBe("Ana");
    expect(firstNameOf("")).toBe("there");
  });

  it("stored names and labels stay markdown-inert (never a link or an image)", () => {
    const text = profileStatusText({ name: "[Eve](https://evil.example)", missing: ["![x](y)"] });
    expect(text).not.toMatch(/(^|[^\\])\[Eve\]\(/);
    expect(text).toContain("\\[Eve\\](https:\u2060//evil.example)");
    expect(text).toContain("\\!\\[x\\](y)");
    expect(profileStatusText({ name: "Lina Sol", missing: ["Emergency contact (name and phone)"] })).toBe(
      "Lina Sol's profile is missing: Emergency contact (name and phone).",
    );
    expect(welcomeText({ firstName: "*Bo*", labels: ["`code`"], profilePath: "/hr/me/profile" })).toContain(
      "Welcome, \\*Bo\\*! ",
    );
  });
});
