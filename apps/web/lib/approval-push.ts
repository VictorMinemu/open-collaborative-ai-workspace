"use client";
import { ApprovalPushRegistration, ApprovalPushStatus, Ok } from "@ocw/contracts";
import { api } from "./api";
import { notificationPermission, requestNotificationPermission } from "./os-notifications";

const PATH = "/api/v1/me/approval-push";
const SCOPE = "/approval-push/";
export const approvalPushKey = ["approval-push"] as const;

export function pushRegistration(data: PushSubscriptionJSON) {
  return ApprovalPushRegistration.parse({ endpoint: data.endpoint, keys: data.keys });
}
export function supportsApprovalPush() {
  return (
    typeof window !== "undefined" &&
    !window.ocwDesktop?.isDesktop &&
    window.isSecureContext &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window
  );
}
export function approvalPushStatus() {
  return api.get(PATH, { schema: ApprovalPushStatus });
}
async function registration() {
  return navigator.serviceWorker.getRegistration(SCOPE);
}

export async function hasApprovalPush() {
  if (!supportsApprovalPush() || notificationPermission() !== "granted") return false;
  try {
    const device = await (await registration())?.pushManager.getSubscription();
    return !!device && (await approvalPushStatus()).enabled;
  } catch {
    return false;
  }
}

async function activated(reg: ServiceWorkerRegistration) {
  if (reg.active) return;
  const worker = reg.installing ?? reg.waiting;
  if (!worker) throw new Error("Approval worker unavailable");
  await new Promise<void>((resolve, reject) => {
    function finish(ready: boolean) {
      window.clearTimeout(timeout);
      worker?.removeEventListener("statechange", changed);
      if (ready) resolve();
      else reject(new Error("Approval worker unavailable"));
    }
    function changed() {
      if (worker?.state === "activated") finish(true);
      if (worker?.state === "redundant") finish(false);
    }
    const timeout = window.setTimeout(() => finish(false), 15000);
    worker.addEventListener("statechange", changed);
    changed();
  });
}

/** Only from a person's click. No subscription is made before explicit OS permission. */
export async function enableApprovalPush(publicKey: string) {
  if (!supportsApprovalPush() || (await requestNotificationPermission()) !== "granted")
    throw new Error("Permission needed");
  const reg = await navigator.serviceWorker.register("/approval-push.js", { scope: SCOPE });
  await activated(reg);
  const applicationServerKey = Uint8Array.from(
    atob(publicKey.replaceAll("-", "+").replaceAll("_", "/")),
    (c) => c.charCodeAt(0),
  );
  let sub = await reg.pushManager.getSubscription();
  if (sub) {
    const current = new Uint8Array(sub.options.applicationServerKey ?? new ArrayBuffer(0));
    if (
      current.length !== applicationServerKey.length ||
      current.some((v, i) => v !== applicationServerKey[i])
    ) {
      await sub.unsubscribe();
      sub = null;
    }
  }
  const device = sub ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey }));
  try {
    await api.put(PATH, { body: pushRegistration(device.toJSON()), schema: Ok });
  } catch (err) {
    if (!sub) await device.unsubscribe().catch(() => false);
    throw err;
  }
}

export async function disableApprovalPush() {
  await api.del(PATH, { schema: Ok });
  const reg = await registration().catch(() => undefined);
  const active = await reg?.pushManager.getSubscription().catch(() => null);
  await active?.unsubscribe().catch(() => false);
  const notifications = await reg?.getNotifications().catch(() => []);
  for (const n of notifications ?? []) n.close();
}
