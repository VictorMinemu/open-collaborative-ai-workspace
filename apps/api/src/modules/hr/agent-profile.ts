import {
  HR_TOOL_LIMITS,
  HR_TOOL_SENTENCES,
  type HrProfileBody,
  type HrProfileField,
  type HrProfileView,
  type HrToolAnswer,
  profileValueOf,
} from "@ocw/contracts";
import { hrPeople, type Tx, withSavepoint } from "@ocw/db";
import { eq } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import type { PermissionService } from "../organization";
import { decideHr, withHrLens } from "./access";
import { no } from "./agent-time";
import { type ProfileProposal, profileFields, proposeProfile, readProfileView } from "./profile";
import { fitText, NO_RECORD_TEXT } from "./text";

/**
 * Phase 07.21-07 (D-22, D-27, PD-07, PD-08, PD-17; 07.19 D-36; ADR-0056): what `ocw_hr_profile` answers. Read and
 * propose a person's profile as the turn's human, under the audience rule:
 * - only in a 1:1 DM whose one human is the asker (`asker.dm`, decided by the route): elsewhere `personal_dm_only`;
 * - the asker's own person (no `personId`, or their own), read as themselves through RLS; anyone else only for a holder
 *   of `hr.manage`, under the lens (`manager_only` otherwise, never a hint whether the person exists);
 * - a member without an HR record reads `NO_RECORD_TEXT`; nothing configured is `profile_no_fields`.
 *
 * A read answers the fields configured now with their values (the person's own data, in their own private chat) and
 * the missing labels. A proposal calls 05's `proposeProfile` with the turn's ids in a savepoint (a refusal leaves
 * nothing): a `proposed` version and ONE `hr.profile_confirm` card in the asker's own DM, decided only by the asker.
 * Nothing is saved until they confirm. Refusals name field labels and closed error codes, never a value; the route's
 * claim and audit carry ids only.
 */

/** Who asks, as the route decided it (the shape of `HrAsker` in `agent-service.ts`). */
export interface ProfileAsker {
  userId: string;
  dm: boolean;
}

/** The turn's ids a proposal records (its card names the agent; the request names the turn). */
export interface HrProfileContext {
  agentId: string;
  eventId: string;
}

/**
 * The answer and whether it carries text someone other than the asker wrote (code review CR-01): a read of another
 * person's profile with any value given. The route then claims the call as untrusted output, so the turn is tainted
 * (side-effecting calls such as `ocw_hr_ask` are refused and proposals warn). The asker's own profile, a proposal and a
 * profile with nothing given yet are the platform's own text.
 */
export interface HrProfileAnswer {
  answer: HrToolAnswer;
  untrustedOutput: boolean;
}

export interface HrProfileAgent {
  profile(tx: Tx, asker: ProfileAsker, body: HrProfileBody, ctx: HrProfileContext): Promise<HrProfileAnswer>;
}

const sameId = (a: string | null | undefined, b: string | null | undefined): boolean =>
  !!a && !!b && a.toLowerCase() === b.toLowerCase();

const clip = (v: string, max: number): string => (v.length <= max ? v : `${v.slice(0, max - 1)}…`);

const ok = (text: string): HrToolAnswer => ({
  ok: true,
  text: text.slice(0, HR_TOOL_LIMITS.textMaxChars),
  personal: true,
});

/** The refusal's fixed sentence plus the failing fields' labels and codes (never a value), within its 300 characters. */
export function invalidSentence(
  fields: readonly HrProfileField[],
  errors: readonly { key: string; code: string }[],
): string {
  const label = new Map(fields.map((f) => [f.key, f.label]));
  const named = errors.map((e) => `${clip(label.get(e.key) ?? e.key, 60)} (${e.code})`).join(", ");
  const sentence = named
    ? `${HR_TOOL_SENTENCES.profile_invalid} Fields: ${named}.`
    : HR_TOOL_SENTENCES.profile_invalid;
  return clip(sentence, 300);
}

const STATE_TEXT: Record<HrProfileView["state"], string> = {
  no_fields: "nothing to collect",
  not_started: "not started",
  incomplete: "incomplete",
  complete: "complete",
};

/** A read: the fields with their values (one line each), then what is still missing and any summary waiting. */
export function profileText(view: HrProfileView, own: boolean): string {
  const whose = own ? "Your profile" : `${clip(view.displayName, 120)}'s profile`;
  const head = [`${whose} (${STATE_TEXT[view.state]}):`];
  const items = view.fields.map((f) => {
    const value = profileValueOf(view.values, f.key).trim();
    const shown = value ? clip(value.replace(/\s*\n\s*/g, " / "), 300) : "(not given)";
    return `- ${clip(f.label, 60)}${f.required ? "" : " (optional)"}: ${shown}`;
  });
  const tail: string[] = [];
  if (view.missing.length > 0)
    tail.push(`Still missing: ${view.missing.map((l) => clip(l, 60)).join(", ")}.`);
  if (view.pending) tail.push("A summary is waiting for a Confirm in this chat.");
  return fitText(head, items, tail);
}

/** A proposal's answer: where the summary went and what will still be missing. */
export function proposedText(p: { name: string; own: boolean; missing: readonly string[] }): string {
  const whose = p.own ? "your profile" : `${clip(p.name, 120)}'s profile`;
  const missing =
    p.missing.length > 0
      ? ` After it, still missing: ${p.missing.map((l) => clip(l, 60)).join(", ")}.`
      : " It completes the profile.";
  return `I sent you a summary of ${whose} to confirm in this chat. Nothing is saved until you press Confirm.${missing}`;
}

export function createHrProfileAgent(core: Core, perms: PermissionService): HrProfileAgent {
  /** The refusal a proposal's error becomes (keys and codes only); null = not a domain error (it propagates). */
  function refusalOf(err: unknown, fields: readonly HrProfileField[]): HrToolAnswer | null {
    if (!(err instanceof HttpError)) return null;
    switch (err.code) {
      case "profile_invalid": {
        const raw = (err.details as { errors?: unknown } | undefined)?.errors;
        const errors = Array.isArray(raw)
          ? raw.filter(
              (e): e is { key: string; code: string } =>
                typeof e?.key === "string" && typeof e?.code === "string",
            )
          : [];
        return { ok: false, code: "profile_invalid", sentence: invalidSentence(fields, errors) };
      }
      case "profile_too_large":
        return {
          ok: false,
          code: "profile_invalid",
          sentence: clip(`${HR_TOOL_SENTENCES.profile_invalid} The answers are too long to store.`, 300),
        };
      case "profile_no_fields":
        return no("profile_no_fields");
      case "manager_only":
        return no("manager_only");
      default:
        return err.statusCode === 404 ? no("not_found") : no("invalid");
    }
  }

  const trusted = (answer: HrToolAnswer): HrProfileAnswer => ({ answer, untrustedOutput: false });

  return {
    async profile(tx, asker, body, ctx) {
      const out = await answerOf(tx, asker, body, ctx);
      return "untrustedOutput" in out ? out : trusted(out);
    },
  };

  async function answerOf(
    tx: Tx,
    asker: ProfileAsker,
    body: HrProfileBody,
    ctx: HrProfileContext,
  ): Promise<HrToolAnswer | HrProfileAnswer> {
    // 07.19 D-36: personal data only in the asker's own 1:1 DM with the agent.
    if (!asker.dm) return no("personal_dm_only");
    const [own] = await tx
      .select({ id: hrPeople.id, displayName: hrPeople.displayName })
      .from(hrPeople)
      .where(eq(hrPeople.userId, asker.userId))
      .limit(1);
    const subjectId = body.personId ?? own?.id ?? null;
    if (subjectId === null) return { ok: true, text: NO_RECORD_TEXT, personal: false };
    const isOwn = own !== undefined && sameId(own.id, subjectId);
    // Someone else's profile is a manager's (never a hint whether that person exists).
    if (!isOwn && !(await decideHr(tx, perms, asker.userId, "hr.manage"))) return no("manager_only");

    const fields = await profileFields(tx);
    if (fields.length === 0) return no("profile_no_fields");

    if (body.propose !== undefined) {
      const values = body.propose;
      const out = await withSavepoint(
        tx,
        async (
          sp,
        ): Promise<{ ok: true; proposal: ProfileProposal } | { ok: false; answer: HrToolAnswer }> => {
          try {
            const proposal = await proposeProfile(sp, core, {
              personId: subjectId,
              values,
              askerUserId: asker.userId,
              agentId: ctx.agentId,
              eventId: ctx.eventId,
            });
            return { ok: true, proposal };
          } catch (err) {
            const answer = refusalOf(err, fields);
            if (!answer) throw err;
            return { ok: false, answer };
          }
        },
        (r) => r.ok,
      );
      if (!out.ok) return out.answer;
      const name = isOwn ? (own?.displayName ?? "") : await nameOf(tx, asker.userId, subjectId);
      return {
        ok: true,
        text: proposedText({ name, own: isOwn, missing: out.proposal.missing }).slice(
          0,
          HR_TOOL_LIMITS.textMaxChars,
        ),
        personal: true,
        approvalId: out.proposal.approvalId,
      } satisfies HrToolAnswer;
    }

    const read = (isManager: boolean) =>
      readProfileView(tx, { personId: subjectId, viewerUserId: asker.userId, isManager });
    try {
      const view = isOwn ? await read(false) : await withHrLens(tx, perms, asker.userId, () => read(true));
      // CR-01: another person's values are their words, not the platform's.
      const given = Object.values(view.values).some((v) => typeof v === "string" && v.trim() !== "");
      return { answer: ok(profileText(view, isOwn)), untrustedOutput: !isOwn && given };
    } catch (err) {
      if (err instanceof HttpError && err.statusCode === 404) return no("not_found");
      throw err;
    }
  }

  /** The display name of someone else's person, under the lens (the asker is a manager here). */
  async function nameOf(tx: Tx, askerUserId: string, personId: string): Promise<string> {
    return withHrLens(tx, perms, askerUserId, async () => {
      const [row] = await tx
        .select({ displayName: hrPeople.displayName })
        .from(hrPeople)
        .where(eq(hrPeople.id, personId))
        .limit(1);
      return row?.displayName ?? "this person";
    });
  }
}
