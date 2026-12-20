import { z } from "zod";
import { Id } from "./common";
import { MiniAppCall, MiniAppResult, MiniAppScope, MiniAppSnapshot } from "./mini-app-api";
import { miniAppLimits as limits, miniAppFits } from "./mini-app-limits";
import { MiniAppKey, miniAppUnique } from "./mini-app-schema";

const base = { abi: z.literal(1), correlation: Id };
const bound = { ...base, scope: MiniAppScope };
const ordered = { ...bound, seq: z.int().positive() };
export const MiniAppHello = z.strictObject({ ...base, kind: z.literal("hello") });
export const MiniAppInit = z
  .unknown()
  .refine((v) => miniAppFits(v, limits.initBytes))
  .pipe(
    z.strictObject({
      ...base,
      kind: z.literal("init"),
      theme: z.enum(["light", "dark"]),
      mode: z.enum(["sample", "live", "copy", "submit"]),
      snapshot: MiniAppSnapshot,
    }),
  );
export type MiniAppInit = z.infer<typeof MiniAppInit>;
export const MiniAppRequest = z
  .unknown()
  .refine((v) => miniAppFits(v, limits.requestBytes))
  .pipe(z.strictObject({ ...ordered, kind: z.literal("request"), call: MiniAppCall }));
export type MiniAppRequest = z.infer<typeof MiniAppRequest>;
export const MiniAppReply = z
  .unknown()
  .refine((v) => miniAppFits(v, limits.resultBytes))
  .pipe(z.strictObject({ ...ordered, kind: z.literal("reply"), result: MiniAppResult }));
export type MiniAppReply = z.infer<typeof MiniAppReply>;
export const MiniAppInvalidate = z.strictObject({
  ...bound,
  kind: z.literal("invalidate"),
  aliases: z.array(MiniAppKey).max(limits.subscriptions).refine(miniAppUnique),
});
export const MiniAppClose = z.strictObject({ ...bound, kind: z.literal("close") });
