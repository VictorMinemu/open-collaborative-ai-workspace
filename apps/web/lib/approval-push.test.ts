import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { pushRegistration } from "./approval-push";

type WorkerEvent = {
  data: unknown;
  notification?: { data: unknown; close: () => void };
  waitUntil: (promise: Promise<void>) => void;
};
function worker() {
  const listeners = new Map<string, (event: WorkerEvent) => void>();
  const shown = new Map<string, { title: string; opts: NotificationOptions; close: () => void }>();
  const opened = vi.fn();
  const records = new Map<string, Response>();
  const cache = {
    put: (key: string, value: Response) => records.set(key, value),
    match: (key: string) => records.get(key)?.clone(),
    delete: (key: string) => records.delete(key),
    keys: () => [...records.keys()],
  };
  const registration = {
    async showNotification(title: string, opts: NotificationOptions) {
      const tag = opts.tag ?? "";
      shown.set(tag, { title, opts, close: () => shown.delete(tag) });
    },
    async getNotifications({ tag }: { tag: string }) {
      const n = shown.get(tag);
      return n ? [n] : [];
    },
  };
  const self = {
    addEventListener: (name: string, listener: (event: WorkerEvent) => void) => listeners.set(name, listener),
    registration,
    clients: { openWindow: opened },
    location: { origin: "https://workspace.example.test" },
  };
  runInNewContext(readFileSync(new URL("../public/approval-push.js", import.meta.url), "utf8"), {
    self,
    caches: { open: async () => cache },
    Response,
    URL,
    Date,
  });
  const event = async (type: string, data: unknown, notification?: WorkerEvent["notification"]) => {
    const waiting: Promise<void>[] = [];
    listeners.get(type)?.({
      data,
      ...(notification ? { notification } : {}),
      waitUntil: (p) => waiting.push(p),
    });
    await Promise.all(waiting);
  };
  const push = (noticeId: string, waiting: boolean) => event("push", { json: () => ({ noticeId, waiting }) });
  return { shown, push, event, opened };
}
describe("approval worker", () => {
  it("coalesces a retry, dismisses on another device's answer and ignores delayed arrivals", async () => {
    const w = worker(),
      id = randomUUID();
    await w.push(id, true);
    await w.push(id, true);
    expect(w.shown.size).toBe(1);
    expect(w.shown.get(id)?.title).toBe("Your approval is needed");
    expect(w.shown.get(id)?.opts.body).toBeUndefined();
    await w.push(id, false);
    expect(w.shown.size).toBe(0);
    await w.push(id, true);
    expect(w.shown.size).toBe(0);
    const next = randomUUID();
    await w.push(next, true);
    await w.event("message", { type: "approval.closed", noticeId: next });
    expect(w.shown.size).toBe(0);
  });
  it("opens the authenticated inbox and never follows a supplied URL", async () => {
    const w = worker(),
      id = randomUUID();
    await w.push("bad", true);
    expect(w.shown.size).toBe(0);
    await w.event("notificationclick", null, {
      data: { noticeId: id, url: "https://attacker.test" },
      close: vi.fn(),
    });
    expect(w.opened).toHaveBeenCalledWith(`/agent/approvals?alert=${id}`);
  });
  it("keeps a PushSubscription's endpoint and required keys only", () => {
    const sub = {
      endpoint: "https://web.push.apple.com/ABC",
      keys: { auth: "A".repeat(22), p256dh: `B${"A".repeat(86)}` },
    };
    expect(pushRegistration({ ...sub, expirationTime: null })).toEqual(sub);
    expect(() => pushRegistration({ endpoint: sub.endpoint })).toThrow();
  });
});
