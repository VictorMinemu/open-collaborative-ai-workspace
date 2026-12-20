import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { type Access, type Identity, MobileError } from "./identity";
import { SessionGate } from "./session-gate";

const owner = { userId: randomUUID(), organizationId: randomUUID(), sessionId: randomUUID() };
const member = { email: "owner@example.test", password: "fixture-password" };
const pass = async () => ({ member: "A" });
const access = (): Access => ({ owner, expiresAt: Date.now() + 5000, request: vi.fn() });
function gateFixture() {
  const identity = {
    signIn: vi.fn(async () => access()),
    refresh: vi.fn(async () => access()),
    signOut: vi.fn(async () => true),
    retire: vi.fn(),
    discard: vi.fn(async () => {}),
    invalidate: vi.fn(),
  } satisfies Identity;
  const hooks = {
    beforeResume: vi.fn(async () => {}),
    beforeLogin: vi.fn(async () => {}),
    retire: vi.fn(async () => {}),
  };
  const gate = new SessionGate(identity, pass, hooks);
  return { gate, identity, hooks };
}
afterEach(() => vi.useRealTimers());
it("unmounts sensitive views immediately and discards a late response on lock and identity change", async () => {
  const { gate, identity, hooks } = gateFixture();
  expect(gate.snapshot()).toEqual({ state: "signed-out" });
  await gate.signIn(member);
  expect(gate.snapshot()).toMatchObject({ state: "ready", page: { member: "A" } });
  const waiting = Promise.withResolvers<{ member: string }>();
  let signal: AbortSignal | undefined;
  const sent = Promise.withResolvers<void>();
  const pending = gate.visit(async (_, s) => {
    signal = s;
    sent.resolve();
    return waiting.promise;
  });
  await sent.promise;
  gate.pause();
  expect(signal?.aborted).toBe(true);
  expect(gate.snapshot()).toEqual({ state: "locked" });
  waiting.resolve({ member: "old" });
  await pending;
  expect(gate.snapshot()).toEqual({ state: "locked" });
  await gate.wake();
  expect(identity.refresh).toHaveBeenCalledTimes(2);
  expect(gate.snapshot().state).toBe("ready");
  identity.refresh.mockResolvedValueOnce({ ...access(), owner: { ...owner, organizationId: randomUUID() } });
  await gate.visit(pass);
  expect(gate.snapshot()).toEqual({ state: "signed-out", reason: "expired" });
  expect(hooks.retire).toHaveBeenCalledOnce();
  expect(identity.discard).toHaveBeenCalled();
});
it("revalidates on every navigation, expires visible state on time and permits explicit recovery", async () => {
  vi.useFakeTimers();
  const { gate, identity } = gateFixture();
  await gate.signIn(member);
  const pending = Promise.withResolvers<Access>();
  identity.refresh.mockReturnValueOnce(pending.promise);
  const next = gate.visit(pass);
  expect(gate.snapshot()).toEqual({ state: "checking" });
  pending.reject(new MobileError("offline"));
  await next;
  expect(gate.snapshot()).toEqual({ state: "offline" });
  await gate.wake();
  expect(gate.snapshot().state).toBe("ready");
  await vi.advanceTimersByTimeAsync(5000);
  expect(gate.snapshot()).toEqual({ state: "locked" });
  await gate.wake();
  expect(gate.snapshot().state).toBe("ready");
  gate.dispose();
  expect(vi.getTimerCount()).toBe(0);
});
it("blocks new logins pending retirement and never replays a failed action on wake", async () => {
  const { gate, identity, hooks } = gateFixture();
  hooks.beforeLogin.mockRejectedValueOnce(new MobileError("offline"));
  await gate.signIn(member);
  expect(identity.signIn).not.toHaveBeenCalled();
  expect(gate.snapshot()).toEqual({ state: "signed-out", reason: "offline" });
  await gate.signIn(member);
  const action = vi.fn(async () => {
    throw new MobileError("offline");
  });
  await gate.visit(action);
  await gate.wake();
  expect(action).toHaveBeenCalledOnce();
  const deferred = Promise.withResolvers<void>();
  hooks.retire.mockReturnValueOnce(deferred.promise);
  const logout = gate.signOut();
  expect(gate.snapshot()).toEqual({ state: "checking" });
  await gate.signIn(member);
  expect(identity.signIn).toHaveBeenCalledOnce();
  deferred.resolve();
  await logout;
  expect(identity.signOut).toHaveBeenCalledOnce();
  expect(gate.snapshot()).toEqual({ state: "signed-out" });
});
it("will not dispatch work while backgrounded or let an interrupted sign-in restore a session", async () => {
  const { gate, identity } = gateFixture();
  const pending = Promise.withResolvers<Access>();
  identity.signIn.mockReturnValueOnce(pending.promise);
  const start = gate.signIn(member);
  await vi.waitFor(() => expect(identity.signIn).toHaveBeenCalledOnce());
  gate.pause();
  pending.resolve(access());
  await start;
  await gate.visit(pass);
  expect(identity.refresh).not.toHaveBeenCalled();
  await gate.wake();
  expect(gate.snapshot()).toEqual({ state: "signed-out" });
});

it("a background change during explicit logout cannot keep a cookie or strand the sign-in form", async () => {
  const { gate, identity } = gateFixture();
  await gate.signIn(member);
  const server = Promise.withResolvers<boolean>();
  identity.signOut.mockReturnValueOnce(server.promise);
  const logout = gate.signOut();
  gate.pause();
  await gate.wake();
  server.resolve(true);
  await logout;
  expect(gate.snapshot()).toEqual({ state: "signed-out" });
  expect(identity.discard).toHaveBeenCalled();
});

it("checks OS consent before a foreground login refresh even if the connection is offline", async () => {
  const { gate, identity, hooks } = gateFixture();
  await gate.signIn(member);
  gate.pause();
  hooks.beforeResume.mockRejectedValueOnce(new MobileError("offline"));
  await gate.wake();
  expect(hooks.beforeResume).toHaveBeenCalledOnce();
  expect(identity.refresh).not.toHaveBeenCalled();
  expect(gate.snapshot()).toEqual({ state: "offline" });
  await gate.wake();
  expect(gate.snapshot().state).toBe("ready");
  gate.dispose();
});

it("lets revoke-only delivery finish before clearing all native requests on sign-out or expiry", async () => {
  for (const expired of [false, true]) {
    const { gate, identity, hooks } = gateFixture();
    await gate.signIn(member);
    const pending = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    hooks.retire.mockImplementationOnce(() => {
      started.resolve();
      return pending.promise;
    });
    if (expired) identity.refresh.mockRejectedValueOnce(new MobileError("expired"));
    const closing = expired ? gate.visit(pass) : gate.signOut();
    await started.promise;
    expect(gate.signedIn()).toBe(false);
    expect(gate.snapshot()).toEqual({ state: "checking" });
    await gate.signIn(member);
    expect(identity.signIn).toHaveBeenCalledOnce();
    expect(identity.signOut).not.toHaveBeenCalled();
    expect(identity.discard).not.toHaveBeenCalled();
    pending.resolve();
    await closing;
    expect(identity.signOut).toHaveBeenCalledTimes(expired ? 0 : 1);
    expect(identity.discard).toHaveBeenCalled();
    expect(gate.snapshot()).toEqual(
      expired ? { state: "signed-out", reason: "expired" } : { state: "signed-out" },
    );
  }
});
it("still discards the login when retirement cannot reach the server", async () => {
  const { gate, identity, hooks } = gateFixture();
  await gate.signIn(member);
  hooks.retire.mockRejectedValueOnce(new MobileError("offline"));
  await gate.signOut();
  expect(identity.signOut).toHaveBeenCalledOnce();
  expect(identity.discard).toHaveBeenCalled();
  expect(gate.snapshot()).toEqual({ state: "signed-out", reason: "offline" });
});
