import { z } from "zod";

/** Contracts `AppToolReply`. */
export const AppToolReply = z.object({
  ok: z.boolean(),
  code: z.string().nullable().default(null),
  text: z.string(),
  outside: z.boolean().default(false),
});
