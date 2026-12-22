import type { IncomingMessage, ServerResponse } from "node:http";

export const FAKE_COMPOSIO_KEY: string;
type Mode = "ok" | "invalid_key" | "forbidden" | "rate_limited" | "plan_limit" | "down";
export interface FakeComposioControl {
  reset?: boolean;
  mode?: Mode;
  validKeys?: string[];
  expireSessions?: boolean;
}
export interface FakeComposioState {
  mode: Mode;
  hits: Record<string, number>;
  keysSeen: string[];
  keyOutsideHeader: boolean;
  sessionUrls: string[];
  lastLink: { auth_config_id: string; user_id: string; callback_url: string } | null;
  lastSession: {
    user_id: string;
    toolkits: { enable: string[] };
    connected_accounts: Record<string, string[]>;
    [field: string]: unknown;
  } | null;
}
type Handle = (req: IncomingMessage, res: ServerResponse, url: URL) => boolean;
export interface FakeComposioHandler extends Handle {
  handle: Handle;
  state(): FakeComposioState;
  control(patch: FakeComposioControl): FakeComposioState;
}
export function createFakeComposio(opts: { publicBase: string }): FakeComposioHandler;
