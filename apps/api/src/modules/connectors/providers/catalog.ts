import { ComposioToolkitSlug } from "@ocw/contracts";
import { z } from "zod";
import type { Core } from "../../../core";
import type { PermissionService } from "../../organization";
import { mayUseUnreviewed } from "../advanced/servers";
import { connectionProviderFor, markNeedsKey, providerState, TOOLKITS_PREFIX } from "./registry";
import { matchToolkits } from "./toolkit-match";
import { type ConnectionProvider, ConnectionProviderError, type ProviderToolkit } from "./types";

/**
 * ADR-0174: the services the company's connection provider offers, read from the provider itself. The copy in Redis only
 * saves the download between two requests: past `FRESH_MS` it is read again, and a service it does not name is looked
 * for in a new read (at most one a minute), so one the provider added today connects today. A provider that does not
 * answer leaves the last copy in use.
 */
const FRESH_MS = 10 * 60 * 1000;
const RETRY_MS = 60 * 1000;
const KEEP_SECONDS = 24 * 60 * 60;
/**
 * ADR-0167: TikTok's guidelines refuse a tool that only uploads to the accounts its own team manages, so its posts go
 * through the person's own browser session, never a connector.
 */
const NOT_OFFERED: ReadonlySet<string> = new Set(["tiktok"]);

const Copy = z.object({
  at: z.number(),
  toolkits: z.array(z.object({ slug: ComposioToolkitSlug, name: z.string().min(1) })),
});
type Copy = z.infer<typeof Copy>;

async function readCopy(core: Core, key: string): Promise<Copy | null> {
  const raw = await core.bus.pub.get(key);
  if (!raw) return null;
  try {
    return Copy.parse(JSON.parse(raw));
  } catch {
    return null;
  }
}

/**
 * What the asker may be offered for `said`, or nothing: the provider is on, and the asker may add a service nobody of
 * the company reviewed (the switch of the public list, or an admin).
 */
export async function providerToolkits(
  core: Core,
  perms: PermissionService,
  ctx: { organizationId: string; userId: string },
  said: string,
): Promise<ProviderToolkit[]> {
  const provider = connectionProviderFor(core);
  if (!provider) return [];
  const open = await core.db.withTenant(
    ctx,
    async (tx) => (await providerState(tx, core)) === "on" && (await mayUseUnreviewed(tx, perms, ctx.userId)),
  );
  if (!open) return [];
  const key = `${TOOLKITS_PREFIX}${ctx.organizationId}`;
  const copy = await readCopy(core, key);
  const age = copy ? Date.now() - copy.at : Number.POSITIVE_INFINITY;
  if (copy && age < (matchToolkits(copy.toolkits, said).exact ? FRESH_MS : RETRY_MS)) return copy.toolkits;
  // Several people asking at once share one download: it is the same catalogue for the whole organization.
  const running = downloads.get(key);
  if (running) return running;
  const started = download(core, provider, ctx, key, copy).finally(() => downloads.delete(key));
  downloads.set(key, started);
  return started;
}

const downloads = new Map<string, Promise<ProviderToolkit[]>>();

async function download(
  core: Core,
  provider: ConnectionProvider,
  ctx: { organizationId: string; userId: string },
  key: string,
  copy: Copy | null,
): Promise<ProviderToolkit[]> {
  const started = new Date();
  try {
    const toolkits = (await provider.toolkits(ctx)).filter((t) => !NOT_OFFERED.has(t.slug));
    await core.bus.pub.set(key, JSON.stringify({ at: Date.now(), toolkits } satisfies Copy), {
      expiration: { type: "EX", value: KEEP_SECONDS },
    });
    return toolkits;
  } catch (error) {
    if (!(error instanceof ConnectionProviderError)) throw error;
    if (error.code === "invalid_key") await markNeedsKey(core, ctx, started);
    return copy?.toolkits ?? [];
  }
}
