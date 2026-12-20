import type { MiniAppInit, MiniAppPublicResponse, MiniAppValues } from "@ocw/contracts";
export function readPublicHandle(fragment: string): string | null;
export function publicFrame(
  source: MiniAppPublicResponse,
  correlation: string,
  theme: "light" | "dark",
): MiniAppInit;
export function publicSubmission(init: MiniAppInit, value: unknown, seq: number): MiniAppValues | null;

export function visibilityGuard(
  hidden: () => boolean,
  mask: () => void,
  check: () => Promise<void>,
  reveal: () => void,
  fail: () => void,
): () => Promise<void>;
