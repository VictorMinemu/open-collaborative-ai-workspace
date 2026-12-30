import type { ModelCheckError } from "@ocw/contracts";
import { MODEL_CATALOG_DEFAULT_URL } from "../../config/env";
import type { Core } from "../../core";
import { EgressRefusedError, egressFor, hostPortOf, readCapped } from "../../lib/egress";
import { type Described, type Page, parseAnthropic, parseCatalogue } from "./parse";

/**
 * The only requests of the check (ADR-0187): GETs of lists, through the egress guard. No text is generated, nothing of
 * the organization is sent but its own credential to its own provider, and no error text or header is ever logged.
 */

const MAX_BYTES = 6 * 1024 * 1024;
const TIMEOUT_MS = 20_000;
const MAX_PAGES = 5;

export class CheckFailed extends Error {
  constructor(readonly code: ModelCheckError) {
    super(`model check failed: ${code}`);
    this.name = "CheckFailed";
  }
}

export interface ListRequest {
  url: string;
  headers: Headers;
  /** The administrator wrote this address, so it may be inside their network (as an MCP server's). */
  own: boolean;
}

async function getJson(core: Pick<Core, "env">, req: ListRequest): Promise<unknown> {
  try {
    const res = await egressFor(core.env).fetch(
      req.url,
      { headers: req.headers },
      {
        maxBytes: MAX_BYTES,
        timeoutMs: TIMEOUT_MS,
        ...(req.own ? { privateAllow: [hostPortOf(req.url)] } : {}),
      },
    );
    if (res.status === 401 || res.status === 403) throw new CheckFailed("refused");
    if (res.status === 429 || res.status >= 500) throw new CheckFailed("unreachable");
    if (res.status !== 200) throw new CheckFailed("bad_answer");
    const { text, truncated } = await readCapped(res, MAX_BYTES);
    if (truncated) throw new CheckFailed("bad_answer");
    try {
      return JSON.parse(text);
    } catch {
      throw new CheckFailed("bad_answer");
    }
  } catch (err) {
    if (err instanceof CheckFailed) throw err;
    if (err instanceof EgressRefusedError && err.code === "too_large") throw new CheckFailed("bad_answer");
    throw new CheckFailed("unreachable");
  }
}

/** A provider's whole list, or `CheckFailed`. A list with no entry at all is an odd answer, never "no models". */
export async function fetchList(
  core: Pick<Core, "env">,
  req: ListRequest,
  parse: (json: unknown) => Page | null,
): Promise<Page["models"]> {
  const page = parse(await getJson(core, req));
  if (!page || page.seen === 0) throw new CheckFailed("bad_answer");
  return page.models;
}

/** Anthropic answers in pages. */
export async function fetchAnthropic(core: Pick<Core, "env">, req: ListRequest): Promise<Page["models"]> {
  const models: Page["models"] = [];
  let after: string | null = null;
  for (let n = 0; n < MAX_PAGES; n++) {
    const url = new URL(req.url);
    url.searchParams.set("limit", "1000");
    if (after) url.searchParams.set("after_id", after);
    const page = parseAnthropic(await getJson(core, { ...req, url: url.toString() }));
    if (!page || (n === 0 && page.seen === 0)) throw new CheckFailed("bad_answer");
    models.push(...page.models);
    if (!page.next || page.next === after) break;
    after = page.next;
  }
  // A dated id and its short one are the same model.
  return [...new Map(models.map((m) => [m.id, m])).values()];
}

// ---------------------------------------------------------------- the public catalogue

const CATALOGUE_KEY = "ocw:model-catalogue:v1";
const CATALOGUE_FRESH_MS = 20 * 3_600_000;
const CATALOGUE_KEEP_SECONDS = 14 * 86_400;

/**
 * What the public catalogue says of every GPT and Claude, read at most once a day per installation. Its last good copy
 * serves while it does not answer; without any, `null` (the model's family decides then).
 */
export async function loadCatalogue(
  core: Pick<Core, "env" | "bus" | "log">,
  now = new Date(),
): Promise<Record<string, Described> | null> {
  const url = core.env.OCW_MODEL_CATALOG_URL;
  if (!url) return null;
  let kept: { at: number; models: Record<string, Described> } | null = null;
  try {
    const raw = await core.bus.pub.get(CATALOGUE_KEY);
    kept = raw ? JSON.parse(raw) : null;
  } catch {
    kept = null;
  }
  if (kept && now.getTime() - kept.at < CATALOGUE_FRESH_MS) return kept.models;
  try {
    const models = parseCatalogue(await getJson(core, { url, headers: new Headers(), own: false }));
    if (!models) throw new CheckFailed("bad_answer");
    await core.bus.pub
      .set(CATALOGUE_KEY, JSON.stringify({ at: now.getTime(), models }), { EX: CATALOGUE_KEEP_SECONDS })
      .catch(() => undefined);
    return models;
  } catch (err) {
    core.log.warn(
      { code: err instanceof CheckFailed ? err.code : "unknown", kept: kept !== null },
      "the public model catalogue was not read",
    );
    return kept?.models ?? null;
  }
}

/** The Codex version ChatGPT's list is asked for when npm does not say (2026-12-30). An old one hides new models. */
export const CODEX_VERSION = "0.172.0";
const CODEX_VERSION_URL = "https://registry.npmjs.org/@openai/codex/latest";

/** The newest Codex, so the plan's list is today's. Public, like the catalogue; never asked when that one is off or the operator's own. */
export async function codexVersion(core: Pick<Core, "env">): Promise<string> {
  if (core.env.OCW_MODEL_CATALOG_URL !== MODEL_CATALOG_DEFAULT_URL) return CODEX_VERSION;
  try {
    const json = await getJson(core, { url: CODEX_VERSION_URL, headers: new Headers(), own: false });
    const version = (json as { version?: unknown } | null)?.version;
    return typeof version === "string" && /^\d{1,4}\.\d{1,4}\.\d{1,4}$/u.test(version)
      ? version
      : CODEX_VERSION;
  } catch {
    return CODEX_VERSION;
  }
}
