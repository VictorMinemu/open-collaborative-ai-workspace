import { setTimeout as delay } from "node:timers/promises";
import type { DirectText } from "@ocw/contracts";
import { messagingCredentials as credentials, messagingReceipts as receipts, type Tx } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";
import { conflict } from "../../lib/errors";
import { createPermissionService } from "../organization";
import { mayManageLink } from "./access";
import { changeLink } from "./accounts";
import { opaque, openRecord } from "./credentials";
import type { Transport } from "./dispatch";
import { acceptInTx } from "./ingress";
import { invalidate } from "./invalidate";
import { fence, type Lease, type Link, lockLease } from "./leases";
import { tokenBinding } from "./telegram";
import { type TelegramFault, type TelegramUpdates, telegramClient, Updates } from "./telegram-client";
import { prepareTelegram } from "./telegram-send";

const UserId = z
  .int()
  .positive()
  .max(2 ** 52 - 1);
const Direct = z.object({
  message_id: UserId,
  chat: z.object({ type: z.literal("private"), id: UserId }),
  from: z.object({ is_bot: z.literal(false), id: UserId }),
  date: z.int().positive().max(8640000000000),
  text: z
    .string()
    .min(1)
    .max(4096)
    .refine((t) => !t.includes("\0") && t.isWellFormed()),
});
const unsupported = [
  "sender_chat",
  "via_bot",
  "business_connection_id",
  "sender_business_bot",
  "forward_origin",
  "forward_from",
  "edit_date",
  "media_group_id",
  "photo",
  "document",
  "sticker",
  "audio",
  "voice",
  "video",
  "animation",
  "poll",
  "contact",
  "location",
  "game",
  "paid_media",
  "is_automatic_forward",
];
export function directUpdate(update: TelegramUpdates[number], offline: boolean): DirectText | null {
  if (Object.keys(update).some((key) => key !== "message" && key !== "update_id")) return null;
  const parsed = Direct.safeParse(update.message);
  if (
    !parsed.success ||
    parsed.data.from.id !== parsed.data.chat.id ||
    unsupported.some((k) => Object.hasOwn(update.message as object, k))
  )
    return null;
  const { date, text, message_id, chat } = parsed.data;
  return {
    id: String(message_id),
    peer: String(chat.id),
    text,
    at: date * 1000,
    source: offline ? "offline" : "live",
  };
}
const DAY = 86400000;
export function pollPolicy(l: Link, now = Date.now()) {
  const idle = !!l.lastUpdate && now - Date.parse(l.lastUpdate) > 6 * DAY;
  const gap = (!!l.lastPoll && now - Date.parse(l.lastPoll) > DAY) || l.reason === "history_gap";
  return { offset: idle ? null : l.nextUpdate, gap, draining: gap || !l.drained || l.status !== "connected" };
}
export async function commitTelegramUpdates(core: Core, lease: Lease, updates: TelegramUpdates) {
  const batch = Updates.parse(updates);
  const d = { core, perms: createPermissionService(core) };
  return core.db.withTenant(lease, async (tx) => {
    const l = await lockLease(tx, lease);
    if (l.provider !== "telegram") throw conflict("Wrong provider.");
    const policy = pollPolicy(l);
    let next = policy.offset;
    const direct: DirectText[] = [];
    let disputed = false;
    for (const update of batch) {
      const id = update.update_id,
        providerKey = opaque(core, "telegram-update", l.id, id);
      const item = directUpdate(update, policy.draining);
      const digest = opaque(
        core,
        "telegram-envelope",
        l.id,
        id,
        item ? JSON.stringify([item.id, item.peer, item.at, item.text]) : "ignored",
      );
      const [receipt] = await tx
        .insert(receipts)
        .values({
          organizationId: l.organizationId,
          linkId: l.id,
          providerKey,
          digest,
          disposition: item ? "direct" : "ignored",
        })
        .onConflictDoNothing()
        .returning({ id: receipts.id });
      if (!receipt) {
        const [seen] = await tx
          .select()
          .from(receipts)
          .where(and(eq(receipts.linkId, l.id), eq(receipts.providerKey, providerKey)));
        if (seen?.digest !== digest) disputed = true;
      }
      if (item) direct.push(item);
      next = Math.max(next ?? 0, id + 1);
    }
    const gap = policy.gap || disputed;
    if (gap) await invalidate(tx, core, l.id);
    await acceptInTx(tx, d, gap ? { ...l, automatic: false, drained: false } : l, direct);
    const now = new Date().toISOString(),
      drained = !gap && (l.drained || !batch.length);
    const saved = await changeLink(tx, l, {
      nextUpdate: next,
      lastPoll: now,
      ...(batch.length ? { lastUpdate: now } : {}),
      leaseUntil: new Date(Date.now() + 90000).toISOString(),
      retryAt: null,
      status: drained ? "connected" : "syncing",
      drained,
      ...(gap ? { automatic: false, reason: "history_gap" } : { reason: null }),
      ...(gap && !batch.length ? { ...fence(l), status: "attention", revision: l.revision + 1 } : {}),
    });
    if ((gap && !policy.gap) || drained !== l.drained)
      await core.audit.record(tx, {
        action: drained ? "messaging.telegram_ready" : "messaging.telegram_gap",
        resourceType: "messaging_link",
        resourceId: l.id,
      });
    return saved.drained;
  });
}
export async function telegramFault(core: Core, lease: Lease, fault: TelegramFault, attempt = 0) {
  return core.db.withTenant(lease, async (tx) => {
    const l = await lockLease(tx, lease);
    const stop =
      ["poll_conflict", "invalid_token", "unavailable"].includes(fault.reason) ||
      (fault.retryAfter ?? 0) > 60 ||
      attempt >= 5;
    if (stop) {
      await invalidate(tx, core, l.id);
      await changeLink(tx, l, {
        ...fence(l),
        automatic: false,
        status: "attention",
        reason: fault.reason,
        revision: l.revision + 1,
      });
      await core.audit.record(tx, {
        action: "messaging.telegram_paused",
        resourceType: "messaging_link",
        resourceId: l.id,
        result: "denied",
        metadata: { reason: fault.reason },
      });
      return null;
    }
    const wait = (fault.retryAfter ?? Math.min(30, 2 ** attempt)) * 1000;
    await changeLink(tx, l, {
      drained: false,
      status: "syncing",
      reason: fault.reason,
      retryAt: new Date(Date.now() + wait).toISOString(),
      leaseUntil: new Date(Date.now() + wait + 90000).toISOString(),
    });
    return wait;
  });
}
async function loadClient(core: Core, tx: Tx, l: Link) {
  if (l.provider !== "telegram" || !l.claimed || !l.enabled || core.env.OCW_MESSAGING_TELEGRAM !== "on")
    throw new Error("Telegram unavailable");
  if (!l.riskBy || !(await mayManageLink(tx, createPermissionService(core), l.id, l.riskBy)))
    throw new Error("Telegram unavailable");
  const binding = tokenBinding({ core }, l);
  const [ref] = await tx
    .select({ id: credentials.secretId })
    .from(credentials)
    .where(
      and(
        eq(credentials.linkId, l.id),
        eq(credentials.generation, l.generation),
        eq(credentials.kind, "token"),
        eq(credentials.handle, binding.handle),
      ),
    );
  if (!ref) throw new Error("Telegram unavailable");
  return telegramClient(core.env, await openRecord(tx, core, binding, ref.id));
}

// A final drain interrupts the one long poll. No second reader ever competes with it.
export function startTelegramPoller(core: Core, lease: Lease) {
  const controller = new AbortController();
  const waiting = new Set<(ok: boolean) => void>();
  let current: AbortController | undefined;
  let observations = 0;
  const finish = (ok: boolean) => {
    for (const cb of waiting) cb(ok);
    waiting.clear();
  };
  const run = async () => {
    let failures = 0;
    while (!controller.signal.aborted) {
      const { policy, client } = await core.db.withTenant(lease, async (tx) => {
        const link = await lockLease(tx, lease);
        return { policy: pollPolicy(link), client: await loadClient(core, tx, link) };
      });
      if (controller.signal.aborted) break;
      current = new AbortController();
      const local = current;
      const answer = await client.poll(
        policy.offset,
        policy.draining || waiting.size > 0,
        AbortSignal.any([controller.signal, current.signal]),
      );
      current = undefined;
      if (controller.signal.aborted) break;
      if (local.signal.aborted) continue;
      if ("reason" in answer || answer.data.length) observations++;
      if ("reason" in answer) {
        const wait = await telegramFault(core, lease, answer, failures++);
        finish(false);
        if (!wait) break;
        await delay(wait, undefined, { signal: controller.signal });
        continue;
      }
      failures = 0;
      const ready = await commitTelegramUpdates(core, lease, answer.data);
      if (!answer.data.length) {
        finish(ready);
        if (policy.gap) break;
        // A misconfigured server can return empty long polls immediately.
        await delay(policy.draining ? 15 : 150, undefined, { signal: controller.signal });
      }
    }
  };
  const done = run()
    .catch(() => {})
    .finally(() => {
      controller.abort();
      finish(false);
    });
  return {
    lease,
    done,
    version: () => (controller.signal.aborted ? null : observations),
    stop: () => {
      controller.abort();
      return done;
    },
    async drain() {
      if (controller.signal.aborted) return false;
      return new Promise<boolean>((resolve) => {
        const cb = (ok: boolean) => {
          clearTimeout(timer);
          waiting.delete(cb);
          resolve(ok);
        };
        const timer = setTimeout(() => cb(false), 12000);
        waiting.add(cb);
        current?.abort();
      });
    },
  };
}
export function telegramPool(core: Core) {
  const active = new Map<string, ReturnType<typeof startTelegramPoller>>();
  const start = (lease: Lease) => {
    if (active.has(lease.linkId)) return;
    const poller = startTelegramPoller(core, lease);
    active.set(lease.linkId, poller);
    void poller.done.then(() => {
      if (active.get(lease.linkId) === poller) active.delete(lease.linkId);
    });
  };
  const transport: Transport = {
    async prepare(lease, outboxId) {
      const poller = active.get(lease.linkId);
      if (
        !poller ||
        poller.lease.epoch !== lease.epoch ||
        poller.lease.writer !== lease.writer ||
        !(await poller.drain())
      )
        return null;
      const version = poller.version();
      if (version === null) return null;
      const client = await core.db.withTenant(lease, async (tx) =>
        loadClient(core, tx, await lockLease(tx, lease)),
      );
      return prepareTelegram(
        client,
        { ...lease, outboxId },
        () => active.get(lease.linkId) === poller && version === poller.version(),
      );
    },
  };
  return {
    start,
    transport,
    stop: async (id: string) => {
      await active.get(id)?.stop();
    },
    close: async () => {
      await Promise.all([...active.values()].map((p) => p.stop()));
    },
  };
}
