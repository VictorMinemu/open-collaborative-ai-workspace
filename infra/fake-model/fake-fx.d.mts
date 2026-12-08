import type { IncomingMessage, ServerResponse } from "node:http";

/** Types for the TypeScript tests that run the fake FX sources in-process (implementation: fake-fx.mjs). */

export const FAKE_FX_DEFAULTS: Readonly<{
  airwallexRate: number;
  rateDate: number;
  ecbDay: string;
  ecbRates: Readonly<Record<string, string>>;
}>;

export interface FakeFxControl {
  /** Back to the defaults before applying the rest. */
  reset?: true;
  airwallexRate?: number;
  rateDate?: number;
  ecbRates?: Record<string, string>;
  ecbDay?: string;
  /** Which source misbehaves: a 302 to `redirect`, else a 200 with `body`, else `status` (default 503). */
  fail?: "airwallex" | "ecb" | "both" | null;
  status?: number;
  redirect?: string | null;
  body?: string | null;
  /** Holds every source answer this long (0-30000 ms): a slow source. */
  delayMs?: number;
}

export interface FakeFxState {
  airwallexRate: number;
  rateDate: number;
  ecbRates: Record<string, string>;
  ecbDay: string;
  fail: "airwallex" | "ecb" | "both" | null;
  status: number;
  redirect: string | null;
  body: string | null;
  delayMs: number;
  /** The last requests (at most 50): which source and its query string. */
  requests: Array<{ source: "airwallex" | "ecb"; query: string }>;
}

/** Returns false outside `/fx/`, else true (it answers asynchronously). */
export interface FakeFxHandler {
  (req: IncomingMessage, res: ServerResponse, url: URL): boolean;
  state(): FakeFxState;
  /** Applies a control patch in-process; throws on an invalid one. */
  control(patch: FakeFxControl): FakeFxState;
}

export function createFakeFx(): FakeFxHandler;
