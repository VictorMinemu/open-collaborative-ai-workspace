import { z } from "zod";
import { CoordinationContent } from "./coordination";

// One private slot per owner. A null payload at a positive revision is a cleared or expired slot.
export const RoutingDraft = z.strictObject({
  version: z.int().nonnegative(),
  payload: CoordinationContent.nullable(),
});
export type RoutingDraft = z.infer<typeof RoutingDraft>;
