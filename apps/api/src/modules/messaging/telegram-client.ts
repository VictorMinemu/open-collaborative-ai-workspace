import { z } from "zod";
import type { Env } from "../../config/env";
import { egressFor } from "../../lib/egress";

const Id = z
  .int()
  .positive()
  .max(2 ** 52 - 1);
const Bot = z.object({ id: Id, is_bot: z.literal(true) });
const Webhook = z.object({ url: z.string().max(4096) });
const Failure = z.object({
  ok: z.literal(false),
  error_code: z.int(),
  parameters: z.object({ retry_after: z.int().positive() }).optional(),
});
const Success = z.object({ ok: z.literal(true), result: z.unknown() });
const Reply = z.object({ message_id: Id, chat: z.object({ id: Id, type: z.literal("private") }) });
export type TelegramFault = {
  reason:
    | "refused"
    | "unavailable"
    | "invalid_token"
    | "webhook"
    | "poll_conflict"
    | "rate_limit"
    | "invalid_identity"
    | "unknown";
  retryAfter?: number;
};
type Method = "getMe" | "getWebhookInfo" | "sendMessage" | "getUpdates";
type Result<T> = { data: T } | TelegramFault;
export const Updates = z
  .array(
    z
      .object({
        update_id: z
          .int()
          .nonnegative()
          .max(Number.MAX_SAFE_INTEGER - 1),
      })
      .passthrough(),
  )
  .max(100);
export type TelegramUpdates = z.infer<typeof Updates>;

// No arbitrary method, host, redirects, SDK retries, raw diagnostics or token-bearing errors.
export function telegramClient(env: Env, token: string) {
  const origin = env.OCW_MESSAGING_TEST_URL ?? "https://api.telegram.org";
  async function call<T>(
    method: Method,
    schema: z.ZodType<T>,
    body: object,
    signal?: AbortSignal,
  ): Promise<Result<T>> {
    if (env.OCW_MESSAGING_TELEGRAM !== "on" || !/^\d{4,16}:[a-zA-Z0-9_-]{30,128}$/.test(token))
      return { reason: "unavailable" };
    try {
      const response = await egressFor(env).fetch(
        `${origin}/bot${token}/${method}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          ...(signal ? { signal } : {}),
        },
        {
          maxBytes: method === "getUpdates" ? 1024 * 1024 : 65536,
          timeoutMs: method === "getUpdates" ? 35000 : 10000,
        },
      );
      if (response.status >= 300 && response.status < 400) return { reason: "unknown" };
      const data: unknown = await response.json();
      const error = Failure.safeParse(data);
      if (error.success && [response.status, 200].includes(error.data.error_code) && !response.ok) {
        const { error_code: code, parameters } = error.data;
        if ((code === 400 || code === 403) && method === "sendMessage") return { reason: "refused" };
        if (code === 401) return { reason: "invalid_token" };
        if (code === 409 && method === "getUpdates") return { reason: "poll_conflict" };
        if (code === 429 && parameters?.retry_after)
          return { reason: "rate_limit", retryAfter: parameters.retry_after };
      }
      const ok = Success.safeParse(data);
      if (response.ok && ok.success) {
        const parsed = schema.safeParse(ok.data.result);
        if (parsed.success) return { data: parsed.data };
      }
    } catch {
      /* Only the safe operation code escapes, even for parse and transport errors. */
    }
    return { reason: "unknown" };
  }
  return {
    async verify(): Promise<{ identity: string } | TelegramFault> {
      const bot = await call("getMe", Bot, {});
      if ("reason" in bot) return bot;
      const webhook = await call("getWebhookInfo", Webhook, {});
      if ("reason" in webhook) return webhook;
      return webhook.data.url ? { reason: "webhook" } : { identity: String(bot.data.id) };
    },
    poll(offset: number | null, draining: boolean, signal: AbortSignal) {
      return call(
        "getUpdates",
        Updates,
        {
          allowed_updates: ["message"],
          timeout: draining ? 0 : 20,
          limit: 100,
          ...(offset === null ? {} : { offset }),
        },
        signal,
      );
    },
    send(peer: string, text: string) {
      return call("sendMessage", Reply, {
        chat_id: peer,
        text,
        link_preview_options: { is_disabled: true },
        allow_paid_broadcast: false,
      });
    },
  };
}
