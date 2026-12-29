import { randomUUID } from "node:crypto";
import {
  type MessagingChallenge,
  MessagingQrFrame,
  PAIR_CODE_WINDOW_MS,
  PersonalCodeFrame,
} from "@ocw/contracts";
import type { Lease, Link } from "./leases";
import { liveLease } from "./leases";

type Actor = { userId: string; sessionId: string };
/** Phase 34: how a member links. `code` carries the number typed for one pairing request, in memory only. */
export type PairingMethod = { method: "qr" } | { method: "code"; phone: string };
type Pending = Actor &
  MessagingChallenge & {
    revision: number;
    lease: Lease;
    counter: number;
    current: MessagingQrFrame | null;
    timer: NodeJS.Timeout;
    method: "qr" | "code";
    /** The pairing number until the worker's `ready` takes it (once). Never logged, stored or returned. */
    phone?: string;
    code: PersonalCodeFrame | null;
  };
export class PairingFrames {
  private readonly pending = new Map<string, Pending>();
  begin(l: Link, actor: Actor, how: PairingMethod = { method: "qr" }): MessagingChallenge {
    if (!l.writer || !l.leaseUntil) throw new Error("Missing pairing lease");
    this.cancel(l.id);
    // A code stays usable on the phone for its whole window (the lease renews meanwhile); a QR rotates within 90 s.
    const deadline =
      how.method === "code"
        ? Date.now() + PAIR_CODE_WINDOW_MS
        : Math.min(Date.now() + 90000, Date.parse(l.leaseUntil));
    const challenge = {
      challengeId: randomUUID(),
      expiresAt: new Date(deadline).toISOString(),
      epoch: l.epoch,
    };
    const timer = setTimeout(() => this.cancel(l.id), Math.max(0, deadline - Date.now())).unref();
    this.pending.set(l.id, {
      ...challenge,
      userId: actor.userId,
      sessionId: actor.sessionId,
      revision: l.revision,
      lease: { organizationId: l.organizationId, writer: l.writer, linkId: l.id, epoch: l.epoch },
      counter: 0,
      current: null,
      timer,
      method: how.method,
      ...(how.method === "code" ? { phone: how.phone } : {}),
      code: null,
    });
    return challenge;
  }
  /** The pairing number, handed to the worker's `ready` answer exactly once; later calls get nothing. */
  takePhone(linkId: string) {
    const p = this.pending.get(linkId);
    const phone = p?.phone;
    if (p) delete p.phone;
    return phone;
  }
  actor(l: Link): Actor | null {
    const p = this.pending.get(l.id);
    return p && p.revision === l.revision && liveLease(l, p.lease) && Date.parse(p.expiresAt) > Date.now()
      ? { userId: p.userId, sessionId: p.sessionId }
      : null;
  }
  publish(lease: Lease, value: string) {
    const p = this.pending.get(lease.linkId);
    if (
      !p ||
      p.lease.organizationId !== lease.organizationId ||
      p.lease.writer !== lease.writer ||
      p.epoch !== lease.epoch
    )
      return;
    p.current = null;
    // WhatsApp sends the next code after about a minute the first time and every 20 s after that (Baileys 7.1.0): one
    // taken off the screen sooner leaves the member with nothing to scan until then.
    const life = p.counter === 0 ? 60000 : 20000;
    const expires = Math.min(Date.now() + life, Date.parse(p.expiresAt));
    if (expires <= Date.now()) return;
    const result = MessagingQrFrame.safeParse({
      value,
      frame: ++p.counter,
      expiresAt: new Date(expires).toISOString(),
    });
    if (result.success) p.current = result.data;
  }
  /** The worker's pairing code for the pending code pairing of this lease (the worker sends it once). */
  publishCode(lease: Lease, value: string) {
    const p = this.pending.get(lease.linkId);
    if (
      p?.method !== "code" ||
      p.lease.organizationId !== lease.organizationId ||
      p.lease.writer !== lease.writer ||
      p.epoch !== lease.epoch ||
      Date.parse(p.expiresAt) <= Date.now()
    )
      return;
    const result = PersonalCodeFrame.safeParse({ code: value, expiresAt: p.expiresAt });
    p.code = result.success ? result.data : null;
  }
  /** The code, only for the session that started this pairing and while it is usable. */
  consumeCode(
    l: Link,
    actor: Actor,
    query: { expectedRevision: number; epoch: number; challengeId: string },
  ): PersonalCodeFrame | null {
    const p = this.pending.get(l.id);
    if (
      p?.method !== "code" ||
      !liveLease(l, p.lease) ||
      p.revision !== l.revision ||
      query.expectedRevision !== p.revision ||
      actor.userId !== p.userId ||
      actor.sessionId !== p.sessionId ||
      query.challengeId !== p.challengeId ||
      query.epoch !== p.epoch
    )
      return null;
    return p.code && Date.parse(p.code.expiresAt) > Date.now() ? p.code : null;
  }
  canCancel(l: Link, actor: Actor, query: { challengeId: string; epoch: number }) {
    const p = this.pending.get(l.id);
    return !!(
      p &&
      l.status === "pairing" &&
      p.revision === l.revision &&
      liveLease(l, p.lease) &&
      p.userId === actor.userId &&
      p.sessionId === actor.sessionId &&
      p.challengeId === query.challengeId &&
      p.epoch === query.epoch
    );
  }
  consume(
    l: Link,
    actor: Actor,
    query: { expectedRevision: number; epoch: number; challengeId: string; after: number },
  ) {
    const p = this.pending.get(l.id);
    if (
      !p ||
      !liveLease(l, p.lease) ||
      p.revision !== l.revision ||
      query.expectedRevision !== p.revision ||
      actor.userId !== p.userId ||
      actor.sessionId !== p.sessionId ||
      query.challengeId !== p.challengeId ||
      query.epoch !== p.epoch
    )
      return null;
    const frame = p.current;
    if (!frame || query.after >= frame.frame) return null;
    p.current = null;
    return Date.parse(frame.expiresAt) > Date.now() ? frame : null;
  }
  cancel(id: string) {
    const p = this.pending.get(id);
    if (p) {
      p.current = null;
      p.code = null;
      delete p.phone;
      clearTimeout(p.timer);
      this.pending.delete(id);
    }
  }
  close() {
    for (const id of this.pending.keys()) this.cancel(id);
  }
}
