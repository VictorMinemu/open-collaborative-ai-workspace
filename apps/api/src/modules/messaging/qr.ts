import { randomUUID } from "node:crypto";
import { type MessagingChallenge, MessagingQrFrame } from "@ocw/contracts";
import type { Lease, Link } from "./leases";
import { liveLease } from "./leases";

type Actor = { userId: string; sessionId: string };
type Pending = Actor &
  MessagingChallenge & {
    revision: number;
    lease: Lease;
    counter: number;
    current: MessagingQrFrame | null;
    timer: NodeJS.Timeout;
  };
export class PairingFrames {
  private readonly pending = new Map<string, Pending>();
  begin(l: Link, actor: Actor): MessagingChallenge {
    if (!l.writer || !l.leaseUntil) throw new Error("Missing pairing lease");
    this.cancel(l.id);
    const deadline = Math.min(Date.now() + 90000, Date.parse(l.leaseUntil));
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
    });
    return challenge;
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
    const expires = Math.min(Date.now() + 20000, Date.parse(p.expiresAt));
    if (expires <= Date.now()) return;
    const result = MessagingQrFrame.safeParse({
      value,
      frame: ++p.counter,
      expiresAt: new Date(expires).toISOString(),
    });
    if (result.success) p.current = result.data;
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
      clearTimeout(p.timer);
      this.pending.delete(id);
    }
  }
  close() {
    for (const id of this.pending.keys()) this.cancel(id);
  }
}
