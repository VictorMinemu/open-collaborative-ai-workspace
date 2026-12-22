import { normalizeConnectorUrl } from "@ocw/contracts";
import { getDomain } from "tldts";
import { isMemberProposableUrl, type MemberUrlOptions } from "../mcp";

/**
 * 07.41-11 (D-04, RESEARCH Pitfall 4): templated registry addresses such as `https://{subdomain}.vendor.com/mcp`.
 *
 * The registry's text is untrusted, so a template is kept only when no value can move it to another host:
 * - the scheme is literal `https://` or `http://`;
 * - no variable sits in the credentials or the port;
 * - the host's fixed suffix after the last label carrying a variable has at least two labels and is not numeric;
 * - when a variable sits in the host, that suffix is a registrable domain or below one under the Public Suffix List,
 *   private section included (`tldts` `getDomain(suffix, { allowPrivateDomains: true })`): a suffix such as
 *   `vercel.app`, `github.io` or `co.uk` is refused, since anyone may register a name under it (07.41-15 review E),
 *   and every filled host's whole registrable domain must sit inside that suffix (`checkFilled`, review I);
 * - the raw template has no whitespace, control or format character, and its host, variables removed, is ASCII
 *   letters, digits, dots and hyphens only, so every reader parses the same host (07.41-15 review I);
 * - every variable used is declared, not secret, and has no `filepath` (or unknown) format.
 *
 * A value fills a variable only as one of its fixed choices (exact match) or, for a free variable, as one DNS label
 * (`^[A-Za-z0-9-]{1,63}$`, not starting or ending with a hyphen). The filled address must then pass
 * `normalizeConnectorUrl` and `isMemberProposableUrl`, and its host must still end with the fixed suffix.
 *
 * Pure: no I/O. Every connection to the filled address still goes through the egress guard.
 */

export const TEMPLATE_LIMITS = Object.freeze({
  /** The stored address's limit (`mcp_registry_servers_remote_url_template_ck`). */
  urlMax: 2048,
  /** The stored variables (`mcp_registry_servers_url_variables_ck`). */
  variablesMax: 16,
  choicesMax: 20,
} as const);

/** One stored variable, the only shape kept (and the table CHECK's): never a description, placeholder or format. */
export interface TemplateVariable {
  isRequired: boolean;
  choices?: string[];
  default?: string;
}

/** A template as stored on a mirror row. */
export interface TemplateRow {
  template: string;
  variables: Record<string, TemplateVariable>;
}

export interface AcceptedTemplate extends TemplateRow {
  ok: true;
  /** The host labels after the last one that carries a variable (at least two). */
  suffix: string;
}

export interface TemplateRefused {
  ok: false;
  code: "template_refused";
}

export type TemplateUrl = { ok: true; url: string } | TemplateRefused;

export interface TemplateVariableView {
  name: string;
  choices: string[] | null;
  free: boolean;
}

const REFUSED: TemplateRefused = Object.freeze({ ok: false, code: "template_refused" });
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const SAFE_VALUE = /^[A-Za-z0-9-]{1,63}$/;
const ALLOWED_FORMATS = new Set([undefined, "string", "number", "boolean"]);

/** One DNS label or path segment: ASCII letters, digits and inner hyphens, 1-63 characters. */
export function isSafeTemplateValue(value: unknown): value is string {
  return (
    typeof value === "string" && SAFE_VALUE.test(value) && !value.startsWith("-") && !value.endsWith("-")
  );
}

interface ParsedTemplate {
  /** Variable names in the order they first appear. */
  names: string[];
  suffix: string;
  /** The whole host as written, variables kept, lowercased: what a person is shown (`templateHost`). */
  hostPattern: string;
  /** How many host labels the filled host has. */
  hostLabels: number;
  /** True when no variable sits in the host: the filled host must equal `suffix`. */
  fixedHost: boolean;
}

/** The template's structure when it follows every rule above that does not need the declarations, else null. */
function parseTemplate(raw: string): ParsedTemplate | null {
  if (typeof raw !== "string" || raw.length > TEMPLATE_LIMITS.urlMax) return null;
  // 07.41-15 review (I): one reading for everyone (this parser, WHATWG URL, the card): no whitespace, control or
  // format character anywhere. This runs on reads too, so a row stored before the rule fills and shows nothing.
  if (UNSAFE_CHARS.test(raw)) return null;
  const scheme = /^https?:\/\//.exec(raw);
  if (!scheme) return null;
  const names: string[] = [];
  // Every brace belongs to exactly one `{name}`: a stray or nested brace refuses the template.
  const stripped = raw.replace(/\{([^{}]*)\}/g, (_m, name: string) => {
    names.push(name);
    return "";
  });
  if (stripped.includes("{") || stripped.includes("}")) return null;
  if (names.length === 0 || names.some((n) => !VARIABLE_NAME.test(n))) return null;
  const rest = raw.slice(scheme[0].length);
  const end = rest.search(/[/?#]/);
  const authority = end === -1 ? rest : rest.slice(0, end);
  if (authority.includes("@") || authority.includes("[") || authority.includes("\\")) return null;
  const colon = authority.indexOf(":");
  const host = colon === -1 ? authority : authority.slice(0, colon);
  if (colon !== -1 && authority.slice(colon).includes("{")) return null;
  // 07.41-15 review (I): the host's fixed parts are ASCII names only (no IDN or lookalike, no underscore), so the host
  // a person is shown is the host the address resolves to.
  if (!HOST_CHARS.test(host.replace(/\{[^{}]*\}/g, ""))) return null;
  const labels = host.split(".");
  let last = -1;
  labels.forEach((label, i) => {
    if (label.includes("{")) last = i;
  });
  // No variable in the host: the whole host is fixed (variables only in the path or query).
  const fixed = labels.slice(last + 1);
  if (fixed.length < 2 || fixed.some((l) => l.length === 0)) return null;
  // A numeric last label would make the host an IPv4 address (WHATWG URL), never a name under a fixed suffix.
  if (/^[0-9]+$/.test(fixed[fixed.length - 1] as string)) return null;
  const suffix = fixed.join(".").toLowerCase();
  // 07.41-15 review (E): a variable host must stay under one registrant's domain. A public suffix (ICANN or private,
  // such as vercel.app or github.io) lets anyone register the filled name. Hosts outside the list (`.test` in the
  // stack's fixtures) are treated by tldts as one-label suffixes, so `vendor.test` is its own registrable domain.
  if (last !== -1 && getDomain(suffix, { allowPrivateDomains: true }) === null) return null;
  return {
    names: [...new Set(names)],
    suffix,
    hostPattern: host.toLowerCase(),
    hostLabels: labels.length,
    fixedHost: last === -1,
  };
}

/** Whitespace, control and format characters (bidi controls, zero-width): never in a template. */
const UNSAFE_CHARS = /[\s\p{Cc}\p{Cf}]/u;
/** A host's fixed characters once its variables are removed. */
const HOST_CHARS = /^[A-Za-z0-9.-]*$/;

function fill(template: string, values: ReadonlyMap<string, string>): string {
  return template.replace(/\{([^{}]*)\}/g, (_m, name: string) => values.get(name) ?? "");
}

/** The filled address, normalised, when it passes the member URL rules and keeps the fixed suffix; else null. */
function checkFilled(raw: string, parsed: ParsedTemplate, opts?: MemberUrlOptions): string | null {
  const normalized = normalizeConnectorUrl(raw);
  if (normalized === null) return null;
  if (!isMemberProposableUrl(normalized, opts).ok) return null;
  let host: string;
  try {
    host = new URL(normalized).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (parsed.fixedHost ? host !== parsed.suffix : !host.endsWith(`.${parsed.suffix}`)) return null;
  if (host.split(".").length !== parsed.hostLabels) return null;
  if (!parsed.fixedHost) {
    // 07.41-15 review (I): the filled host's whole registrable domain sits inside the fixed suffix. A value that makes
    // part of the host a public suffix (`{team}.s3.{region}.amazonaws.com` with `eu-west-1`) is refused.
    const domain = getDomain(host, { allowPrivateDomains: true });
    if (domain === null || !(parsed.suffix === domain || parsed.suffix.endsWith(`.${domain}`))) return null;
  }
  return normalized;
}

function objectOrNull(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Keeps a templated registry address with its used variables in the stored shape, or refuses it. Declared variables
 * the address does not use are dropped (secret ones included); choices and defaults that are not one safe label are
 * dropped, and a variable whose every choice was dropped refuses the template.
 */
export function acceptTemplate(
  raw: string,
  declared: unknown,
  opts?: MemberUrlOptions,
): AcceptedTemplate | TemplateRefused {
  const parsed = parseTemplate(raw);
  if (!parsed || parsed.names.length > TEMPLATE_LIMITS.variablesMax) return REFUSED;
  const inputs = objectOrNull(declared);
  if (!inputs) return REFUSED;
  const variables: Record<string, TemplateVariable> = {};
  const sample = new Map<string, string>();
  for (const name of parsed.names) {
    const input = Object.hasOwn(inputs, name) ? objectOrNull(inputs[name]) : null;
    if (!input) return REFUSED;
    if (input.isSecret === true || !ALLOWED_FORMATS.has(input.format as string | undefined)) return REFUSED;
    const variable: TemplateVariable = { isRequired: input.isRequired === true };
    if (input.choices !== undefined) {
      if (!Array.isArray(input.choices)) return REFUSED;
      const choices = [...new Set(input.choices.filter(isSafeTemplateValue))].slice(
        0,
        TEMPLATE_LIMITS.choicesMax,
      );
      if (choices.length === 0) return REFUSED;
      variable.choices = choices;
    }
    const fallback = input.default;
    if (isSafeTemplateValue(fallback) && (!variable.choices || variable.choices.includes(fallback))) {
      variable.default = fallback;
    }
    variables[name] = variable;
    sample.set(name, variable.choices?.[0] ?? "a");
  }
  // The static parts (https, a public suffix, no local name) are checked with sample values; then every declared
  // choice and default, one variable at a time (07.41-15 review I). A free value is checked again when it is filled.
  if (checkFilled(fill(raw, sample), parsed, opts) === null) return REFUSED;
  for (const name of parsed.names) {
    const variable = variables[name] as TemplateVariable;
    const values = new Set([...(variable.choices ?? []), ...(variable.default ? [variable.default] : [])]);
    for (const value of values) {
      const one = new Map(sample).set(name, value);
      if (checkFilled(fill(raw, one), parsed, opts) === null) return REFUSED;
    }
  }
  return { ok: true, template: raw, variables, suffix: parsed.suffix };
}

/**
 * Fills a template (accepted, or read back from a mirror row) with the given values; a variable without a value takes
 * its default. Refused when a value is missing, is not an exact choice, is not one safe label, or the filled address
 * breaks the member URL rules or leaves the fixed suffix.
 */
export function substituteTemplate(
  row: TemplateRow,
  values: Readonly<Record<string, string | undefined>>,
  opts?: MemberUrlOptions,
): TemplateUrl {
  const parsed = parseTemplate(row.template);
  if (!parsed) return REFUSED;
  const filled = new Map<string, string>();
  for (const name of parsed.names) {
    const variable = Object.hasOwn(row.variables, name) ? row.variables[name] : undefined;
    if (!variable) return REFUSED;
    const value = (Object.hasOwn(values, name) ? values[name] : undefined) ?? variable.default;
    if (!isSafeTemplateValue(value)) return REFUSED;
    if (variable.choices !== undefined && !variable.choices.includes(value)) return REFUSED;
    filled.set(name, value);
  }
  const url = checkFilled(fill(row.template, filled), parsed, opts);
  return url === null ? REFUSED : { ok: true, url };
}

/**
 * The host a person is shown for a template: the WHOLE host pattern, every fixed part and every variable kept
 * (`evil-{team}.vercel.app`, never only the suffix, which would hide what the publisher put before it), lowercased;
 * null for a template these rules refuse (07.41-15 review E).
 */
export function templateHost(template: string): string | null {
  return parseTemplate(template)?.hostPattern ?? null;
}

/** What a choice card may show: each variable's name, its fixed choices (or null) and whether it is free. */
export function templateVariablesView(row: TemplateRow): TemplateVariableView[] {
  const parsed = parseTemplate(row.template);
  if (!parsed) return [];
  const out: TemplateVariableView[] = [];
  for (const name of parsed.names) {
    const variable = Object.hasOwn(row.variables, name) ? row.variables[name] : undefined;
    if (!variable) return [];
    const choices = Array.isArray(variable.choices) ? variable.choices.filter(isSafeTemplateValue) : null;
    out.push({ name, choices: choices && choices.length > 0 ? choices : null, free: !choices?.length });
  }
  return out;
}
