import type { CoordinationCase, CoordinationContent, Member } from "@ocw/contracts";

import { leaveRange, plain, requestBody } from "./language";

export type Handoff = Omit<CoordinationContent, "dueAt">;
export type Intent = Handoff | { kind: "vacation"; days?: number; dates?: { from: string; to: string } };
type Person = Pick<Member, "displayName" | "userId">;

export const playbooks = [
  {
    label: "Operations",
    check: "Check material availability before installation",
    evidence: "Supplier confirms delivery before the installation slot",
    subject:
      "Confirm the material arrival date before installation. If the dates conflict, include two options with their costs.",
  },
  {
    label: "Client services",
    check: "Watch for approval before the client handover",
    evidence: "The handover has written approval",
    subject:
      "Review the client handover. Flag any missing approval and draft a reply for review before contacting the client.",
  },
  {
    label: "Onboarding",
    check: "Confirm access and equipment before the start date",
    evidence: "The access and equipment checklist is complete",
    subject:
      "Check access and equipment for the new starter. Confirm what is ready and identify any outstanding owner.",
  },
] as const;

// Only explicit, bounded commands open a review. Everything else stays in the private composer.
export function intentFor(text: string, people: readonly Person[]): Intent | null {
  const normalized = requestBody(text);
  const range =
    /^(?:solicita|solicitar|pide|pedir|quiero|necesito|me gustar[ií]a)(?: (?:pedir|coger|tomar|tomarme|solicitar))?(?: unos d[ií]as de)? vacaciones del (.+?) al (.+?)[.!?]?$/iu.exec(
      normalized,
    ) ??
    /^request (?:vacation|time off) from (\d{4}-\d{2}-\d{2}) to (\d{4}-\d{2}-\d{2})[.!]?$/iu.exec(normalized);
  if (range?.[1] && range[2]) {
    const dates = leaveRange(range[1], range[2]);
    return dates ? { kind: "vacation", dates } : null;
  }
  if (
    /^(?:[¿]?cu[aá]ntos d[ií]as de vacaciones (?:me quedan|tengo)|[¿]?me quedan d[ií]as de vacaciones|[¿]?cu[aá]ntas vacaciones me quedan|mis vacaciones|my time off|my vacation balance)[?!.]?$/iu.test(
      normalized,
    )
  )
    return { kind: "vacation" };
  const vacation =
    /^(?:set (?:annual )?(?:vacation|leave)(?: allowance)? to (\d{1,3}) days|(?:configura|establece|pon) (\d{1,3}) d[ií]as de vacaciones)(?: al a[nñ]o| per year)?[.!]?$/iu.exec(
      normalized,
    );
  if (vacation) {
    const days = Number(vacation[1] ?? vacation[2]);
    return days > 0 && days <= 365 ? { kind: "vacation", days } : null;
  }
  if (/^(?:ask|tell) (?:me|my|the|your|a|if|whether|how|what|why|who|when|where)\b/iu.test(normalized))
    return null;
  const match =
    /^(av[ií]sa(?:le|r|rle)? a|notifica(?:r)? a|dile a|decirle a|comun[ií]cale a|tell|notify|p[ií]dele a|pide a|pedir(?:le)? a|preg[uú]nta(?:r|rle|le)? a|ask)\s+(.+)$/iu.exec(
      normalized,
    );
  if (!match?.[1] || !match[2]) return null;
  const body = match[2];
  const asks = /^(?:ask|p)/iu.test(match[1]);
  // "Ask Ana to check it" is a task; "ask Ana when it arrives" and "pregúntale a Ana" want an answer (ADR-0151).
  const kindOf = (rest: string) =>
    !asks
      ? "notice"
      : /^preg/iu.test(match[1] ?? "") ||
          (/^ask$/iu.test(match[1] ?? "") &&
            /^(?:if|whether|what|when|where|who|which|why|how)\b|\?$/iu.test(rest))
        ? "question"
        : "request";
  const matches = people
    .flatMap((person) => {
      const name = person.displayName.trim();
      const alias = [name, name.split(/\s+/u)[0]].find(
        (part) =>
          part &&
          plain(body).startsWith(plain(part)) &&
          (body.length === part.length || /[\s,:]/u.test(body.charAt(part.length))),
      );
      return alias ? [{ id: person.userId, length: alias.length }] : [];
    })
    .sort((a, b) => b.length - a.length);
  const best = matches[0];
  if (!best || best.length === matches[1]?.length)
    return { kind: kindOf(body), recipientId: "", subject: body };
  const rest = body
    .slice(best.length)
    .replace(/^[\s,:]+/u, "")
    .replace(/^(?:de que|que|de|to|that|about)\s+/iu, "");
  return {
    kind: kindOf(rest),
    recipientId: best.id,
    subject: rest.replace(/^./u, (letter) => letter.toUpperCase()),
  };
}

export function attention(c: CoordinationCase, viewer: string, now: number, hours: number) {
  const mine = c.recipientId === viewer;
  switch (c.state) {
    case "delivered":
      return mine ? "For your information" : "Delivered";
    case "requested":
      if (c.kind === "question") return mine ? "Question for you" : "Waiting for an answer";
      return mine ? "Request for you" : "Waiting for acceptance";
    case "alternative":
      return mine ? "Alternative proposed" : "Review alternative";
    case "at_risk":
      return mine ? "Date change pending" : "Review date change";
    case "accepted": {
      if (c.dueAt) {
        const left = Date.parse(c.dueAt) - now;
        if (left <= 0) return "Overdue";
        if (left <= hours * 3600000) return "Due soon";
      }
      return mine ? "Your commitment" : "Accepted";
    }
    case "submitted":
      return mine ? "Awaiting verification" : "Verify result";
    case "acknowledged":
      return "Acknowledged";
    case "verified":
      return "Verified";
    case "answered":
      return "Answered";
    case "declined":
      return "Declined";
    case "withdrawn":
      return "Withdrawn";
  }
}
export const finished = (c: CoordinationCase) =>
  ["declined", "withdrawn", "verified", "acknowledged", "answered"].includes(c.state);
export function coverage(rows: readonly CoordinationCase[], id: string) {
  const own = rows.filter((c) => c.recipientId === id);
  return {
    active: own.filter((c) => c.state === "accepted" || c.state === "at_risk").length,
    unanswered: own.filter((c) => c.state === "requested").length,
  };
}
export function reviewWindow(rows: readonly CoordinationCase[], hours: number) {
  let sample = 0,
    alerts = 0,
    late = 0;
  for (const c of rows) {
    if (c.state !== "verified" || !c.dueAt) continue;
    const start = c.events.findLast((e) => e.action === "accept" || e.action === "approve");
    const end = c.events.findLast((e) => e.action === "submit");
    if (!start || !end) continue;
    const deadline = Date.parse(c.dueAt);
    const warning = deadline - hours * 3600000;
    sample++;
    if (Date.parse(end.at) > deadline) late++;
    // A submitted result is waiting on the requester. Only a revision reopens it.
    const last = c.events.findLast((e) => Date.parse(e.at) <= warning);
    if (
      Date.parse(start.at) <= warning &&
      last &&
      ["accept", "approve", "revise", "keep", "reschedule"].includes(last.action)
    )
      alerts++;
  }
  return { sample, alerts, late };
}

export function dateConflict(c: CoordinationCase) {
  const proposed = c.events.at(-1)?.proposedDueAt;
  if (!proposed || !c.dueAt || (c.state !== "at_risk" && c.state !== "alternative")) return null;
  const minutes = Math.ceil((Date.parse(proposed) - Date.parse(c.dueAt)) / 60000);
  if (minutes <= 0) return null;
  if (minutes >= 1440)
    return [
      `${Math.floor(minutes / 1440)}d`,
      Math.floor((minutes % 1440) / 60) ? `${Math.floor((minutes % 1440) / 60)}h` : "",
    ]
      .filter(Boolean)
      .join(" ");
  const hours = Math.floor(minutes / 60);
  return [hours ? `${hours}h` : "", minutes % 60 ? `${minutes % 60}m` : ""].filter(Boolean).join(" ");
}

export function exposedWork(items: readonly CoordinationCase[], id: string, until: number) {
  return items
    .filter(
      (i) =>
        i.recipientId === id &&
        (i.state === "accepted" || i.state === "at_risk") &&
        i.dueAt &&
        Date.parse(i.dueAt) <= until,
    )
    .sort((a, b) => Date.parse(a.dueAt ?? "") - Date.parse(b.dueAt ?? ""));
}

// Reuse evidence only for the same outcome between the same two people. Never forward the old answer.
export function prepareDecision(items: readonly CoordinationCase[], c: CoordinationCase, viewer: string) {
  const prior = items
    .filter(
      (i) =>
        i.id !== c.id &&
        i.state === "verified" &&
        i.senderId === c.senderId &&
        i.recipientId === c.recipientId &&
        i.subject === c.subject &&
        Date.parse(i.updatedAt) < Date.parse(c.createdAt),
    )
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0];
  const correction = prior?.events.findLast((e) => e.action === "revise")?.note;
  const overlaps =
    c.dueAt && c.recipientId === viewer && c.state === "requested"
      ? items.filter(
          (i) =>
            i.id !== c.id &&
            i.recipientId === viewer &&
            (i.state === "accepted" || i.state === "at_risk") &&
            i.dueAt &&
            Math.abs(Date.parse(i.dueAt) - Date.parse(c.dueAt ?? "")) <= 3600000,
        ).length
      : 0;
  return { prior, correction, overlaps };
}
