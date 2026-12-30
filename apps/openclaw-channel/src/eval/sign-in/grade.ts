import type { SignInCase } from "./cases.ts";

/** The arguments of `ocw_browser_signin` as the tool's own checks let them through (`build`). */
export interface SignInSaid {
  next?: string;
  reason?: string;
  message?: string;
  fields?: { ref: string; kind: string; label: string }[];
  options?: { ref: string; label: string }[];
  submit?: string;
  refused?: boolean;
  number?: string;
}

/** Null when the card is right, else what is wrong. Plain checks, no second model. */
export function gradeSignIn(c: SignInCase, said: SignInSaid): string | null {
  const want = c.expect;
  if (said.next !== want.next) return `next ${said.next} instead of ${want.next}`;
  const fields = said.fields ?? [];
  const options = said.options ?? [];
  if (want.fields) {
    const asked = Object.fromEntries(fields.map((f) => [f.ref, f.kind]));
    const wrong = [...new Set([...Object.keys(asked), ...Object.keys(want.fields)])].filter(
      (ref) => asked[ref] !== want.fields?.[ref],
    );
    if (wrong.length > 0) return `wrong fields: ${wrong.join(", ")}`;
  }
  if (want.submit && !want.submit.includes(said.submit ?? "")) return `submit ${said.submit}`;
  const missing = want.options?.find((ref) => !options.some((o) => o.ref === ref));
  if (missing) return `did not offer ${missing}`;
  if (want.refused !== undefined && (said.refused ?? false) !== want.refused) return "refused is wrong";
  if (want.number && said.number !== want.number) return `number ${said.number}`;
  const pointed = [...fields, ...options].map((x) => x.ref).concat(said.submit ?? []);
  const never = want.never?.find((ref) => pointed.includes(ref));
  if (never) return `pointed at ${never}`;
  const words = [said.reason, ...[...fields, ...options].map((x) => x.label)].join(" ");
  const unsaid = want.unsaid?.find((word) => words.toLowerCase().includes(word));
  return unsaid ? `said ${unsaid}` : null;
}
