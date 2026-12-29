import { dirname, isAbsolute, join } from "node:path";
export const stems = [
  "messaging-accounts",
  "messaging-relink",
  "messaging-telegram-conflict",
  "messaging-routing",
  "messaging-queue",
  "messaging-takeover",
  "messaging-limits",
  "messaging-suppressed",
] as const;
export type State = (typeof stems)[number];
export function evidenceName(stem: State, project: string, theme: "light" | "dark") {
  if (!stems.includes(stem) || !["desktop", "mobile"].includes(project) || !["light", "dark"].includes(theme))
    throw Error("Unexpected review state");
  return `${stem}-${project}-${theme}.png`;
}
export function assertMessagingRun(env: Record<string, string | undefined>) {
  const project = env.COMPOSE_PROJECT_NAME;
  const block = /^ocw-msg-([1-9]\d{1,2})$/.exec(project ?? "")?.[1];
  const urls = [env.OCW_E2E_FAKE_URL, env.OCW_E2E_BASE_URL, env.OCW_E2E_API_URL];
  const file = env.OCW_E2E_ENV_FILE;
  if (
    !block ||
    Number(block) > 654 ||
    env.NODE_ENV === "production" ||
    env.OCW_E2E_MESSAGING !== "1" ||
    env.OCW_E2E_STORAGE_PROJECT !== project + "-storage" ||
    !/^[a-f0-9]{64}$/.test(env.OCW_E2E_MESSAGING_KEY ?? "") ||
    !env.OCW_SETUP_TOKEN ||
    !env.OCW_E2E_MESSAGING_RUN ||
    !file ||
    !isAbsolute(file) ||
    env.OCW_MESSAGING_EVIDENCE_DIR !== join(dirname(file), "evidence") ||
    new Set(urls).size !== 3 ||
    !urls.every(
      (v) =>
        v?.startsWith(`http://127.0.0.1:${block}`) &&
        /^http:\/\/127\.0\.0\.1:\d{4,5}$/.test(v) &&
        String(Number(v.split(":")[2])).length === block.length + 2,
    )
  )
    throw Error("Isolated messaging fixtures required");
}
type PeerSignal =
  | "open"
  | "different"
  | "qr"
  | "logout"
  | "offline"
  | "sync"
  | "drain"
  | "replaced"
  | "refresh"
  | "reconnect"
  | "history"
  | "ticket"
  | "tickets"
  | "menu"
  | "unknown"
  | "private"
  | "baja"
  | "alta"
  | "persona"
  | "offline-baja"
  | "offline-alta"
  | "unsupported"
  // Phase 34 (34-06): the phone accepts the pairing code, one personal history set, one personal live text.
  | "pair_code"
  | "personal_history"
  | "personal_text";
export type TestMode = "ok" | "unknown" | "poll_conflict" | "rate_limit" | "failed" | "revoke_failed";
export type ModelMode = "ok" | "pause" | "lost" | "unsafe" | "refuse";
export type BotFixture = { id: string; token: string };
export type Counters = {
  sends: number;
  disclosures: number;
  updates: number;
  polls: number;
  epoch: number;
  alive: boolean;
  remaining: number;
};
async function control<T>(values: Record<string, unknown>): Promise<T> {
  assertMessagingRun(process.env);
  const res = await fetch(`${process.env.OCW_E2E_FAKE_URL}/__messaging`, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(3000),
    headers: {
      authorization: `Bearer ${process.env.OCW_E2E_MESSAGING_KEY}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(values),
  });
  if (!res.ok) throw Error("Messaging fixture unavailable");
  return (await res.json()) as T;
}
export const peer = {
  bot: () => control<BotFixture>({ op: "new" }),
  rotate: (id: string) => control<{ token: string }>({ op: "rotate", id }),
  hook: (id: string, on: boolean) => control({ op: "hook", id, on }),
  events: (id: string, items: PeerSignal[], slot = 1) => control({ op: "events", id, items, slot }),
  mode: (id: string, mode: TestMode) => control({ op: "mode", id, mode }),
  stats: (id: string) => control<Counters>({ op: "stats", id }),
  model: (mode: ModelMode) => control({ op: "model", mode }),
  modelStats: () => control<{ calls: number; held: number; leaks: number }>({ op: "modelStats" }),
};
