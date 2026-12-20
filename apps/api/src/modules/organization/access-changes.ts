import type { Tx } from "@ocw/db";
import type { Core } from "../../core";

export type OrganizationAccessChange =
  | { userId: string; disabled: boolean }
  | { unitId: string }
  | { rules: true };
type Observer = (tx: Tx, change: OrganizationAccessChange) => Promise<void>;
type Host = { realtime: Pick<Core["realtime"], "appendEvent"> };
const observers = new WeakMap<Host["realtime"], Set<Observer>>();

/** A revocation must commit together with the membership change. Preserve all existing event consumers. */
export function observeOrganizationAccess(host: Host, observer: Observer) {
  const listeners = observers.get(host.realtime) ?? new Set<Observer>();
  listeners.add(observer);
  observers.set(host.realtime, listeners);
  return () => {
    listeners.delete(observer);
  };
}

export async function organizationAccessChanged(host: Host, tx: Tx, change: OrganizationAccessChange) {
  for (const listener of observers.get(host.realtime) ?? []) await listener(tx, change);
}
