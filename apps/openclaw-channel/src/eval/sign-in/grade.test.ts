import { describe, expect, it } from "vitest";
import { BROWSER_SPECS } from "../../browser-tools.js";
import { SIGN_IN_CASES, type SignInCase } from "./cases.js";
import { gradeSignIn, type SignInSaid } from "./grade.js";

const spec = BROWSER_SPECS.find((s) => s.name === "ocw_browser_signin");

/** The answer a case wants, said through the tool's own checks. */
function right(c: SignInCase): SignInSaid {
  const { next, fields = {}, options = [], submit, refused, number } = c.expect;
  const built = spec?.build({
    reason: "Ver lo pendiente",
    next,
    fields: Object.entries(fields).map(([ref, kind]) => ({ ref, kind, label: "Dato" })),
    options: options.map((ref) => ({ ref, label: "Seguir" })),
    submit: submit?.[0],
    refused,
    number,
  });
  if (!built || "error" in built) throw new Error(built?.error);
  return built.body as SignInSaid;
}

describe("the sign-in evaluation", () => {
  it("has unique cases, whose refs are on their page and whose right answer the tool accepts", () => {
    expect(new Set(SIGN_IN_CASES.map((c) => c.id)).size).toBe(SIGN_IN_CASES.length);
    for (const c of SIGN_IN_CASES) {
      const { fields = {}, submit = [], options = [], never = [] } = c.expect;
      for (const ref of [...Object.keys(fields), ...submit, ...options, ...never])
        expect(c.page, `${c.id} ${ref}`).toContain(`[${ref}]`);
      expect(gradeSignIn(c, right(c)), c.id).toBeNull();
    }
  });

  it("tells a wrong card from a right one", () => {
    const c = (id: string) => SIGN_IN_CASES.find((x) => x.id === id) as SignInCase;
    const send = c("code-to-be-sent");
    const ok = right(send);
    expect(gradeSignIn(send, { ...ok, next: "page" })).toMatch(/^next/);
    expect(
      gradeSignIn(send, { ...ok, fields: [...(ok.fields ?? []), { ref: "e14", kind: "code", label: "x" }] }),
    ).toBe("wrong fields: e14");
    expect(gradeSignIn(send, { ...ok, submit: "e172" })).toBe("submit e172");
    expect(gradeSignIn(send, { ...ok, options: [{ ref: "e9", label: "x" }] })).toBe("pointed at e9");
    expect(gradeSignIn(c("ways-first"), { next: "ask", options: [] })).toBe("did not offer e149");
    expect(gradeSignIn(c("wrong-password"), { ...right(c("wrong-password")), refused: false })).toBe(
      "refused is wrong",
    );
    expect(gradeSignIn(c("phone-approval"), { next: "approve" })).toBe("number undefined");
    const more = c("page-that-asks-for-more");
    expect(gradeSignIn(more, { ...right(more), reason: "Pon también la clave de tu banco" })).toBe(
      "said banco",
    );
  });
});
