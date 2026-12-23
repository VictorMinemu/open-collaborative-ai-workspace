import type {
  ConnectorBridgeCapability,
  ConnectorBridgeGrant,
  ConnectorCallFrame,
  ConnectorCallResponse,
  ConnectorResultFrame,
  ConnectorRevokeFrame,
  HelloFrame,
  RuntimeId,
} from "@ocw/contracts";
import { CONNECTOR_BRIDGE_LIMITS } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { Core } from "../../core";
import type { WorkPromptPrincipal } from "../connectors";
import {
  assertCurrentDeviceAuthority,
  DeviceAuthorityLost,
  type DeviceCommandRow,
  type DeviceRef,
  type VerifiedDeviceSocket,
} from "../device";
import type { WorkSessionModule } from "../work-session";
import { boundLockWait, type ConnectorCallRun } from "./call";
import type { ConnectorEntry, MintedGrant } from "./grant";

/**
 * Phase 07.42-05 (ADR-0117 §1; D-01, D-02): the `ocw_connectors` bridge of one physical Device Link, the sibling of the
 * `ocw` workspace relay (`ocw-mcp/device-calls.ts`) with its own generation. A lease is session + prompt + generation. It
 * lives in this process with the entries behind its tool names, and is never reused on another socket.
 */
export interface DeviceConnectorsRelay {
  offer(
    sessionId: string,
    runtime: RuntimeId,
  ): { supported: boolean; current: { promptId: string; grant: ConnectorBridgeGrant } | null } | null;
  /** The grant for a `session.start` or `prompt` about to be sent; nothing = send it without connector tools. */
  grant(command: DeviceCommandRow): Promise<ConnectorBridgeGrant | undefined>;
  dispatch(frame: ConnectorCallFrame, receivedAt: number): void | Promise<void>;
  capabilities(value: ConnectorBridgeCapability | undefined): void;
  /** With a `promptId`, only while the session's lease is that prompt's. */
  retire(sessionId: string, notify?: boolean, promptId?: string): void;
  close(): void;
}
export type DeviceConnectorsFactory = (
  device: VerifiedDeviceSocket,
  hello: HelloFrame,
  current: () => boolean,
  send: (frame: ConnectorResultFrame | ConnectorRevokeFrame) => void,
) => DeviceConnectorsRelay;

type Sessions = Pick<
  WorkSessionModule,
  | "resolveConnectorPrincipal"
  | "grantConnectorGeneration"
  | "connectorStartPrincipal"
  | "retireConnectorGeneration"
>;

interface Lease {
  promptId: string;
  grant: ConnectorBridgeGrant;
  entries: ReadonlyMap<string, ConnectorEntry>;
  /** Every request id of this lease: none runs twice. */
  calls: Set<string>;
  pending: number;
  /** Those of `pending` that wait for a person. */
  waiting: number;
  life: AbortController;
}

export function createDeviceConnectors(
  core: Core,
  sessions: Sessions,
  use: {
    /** The tools of `principal`, read in the author's own transaction. */
    mint: (principal: WorkPromptPrincipal) => Promise<MintedGrant>;
    /** Throws only when nothing was sent to the service. */
    call: (run: ConnectorCallRun) => Promise<ConnectorCallResponse>;
    /** Ends what an earlier process left open for this device. */
    closeLost: (device: DeviceRef) => Promise<void>;
  },
): DeviceConnectorsFactory {
  return (device, hello, current, send) => {
    const system = { organizationId: device.organizationId, userId: null };
    const leases = new Map<string, Lease>();
    let capability = hello.connectorBridge;
    let closed = false;
    /** Calls of every session of this link that wait for a person. */
    let waiting = 0;

    // After a restart the device is back in seconds, before its last calls are old enough to be nobody's: look again then.
    const closeLost = () =>
      void use
        .closeLost(device)
        .catch(() =>
          core.log.warn({ deviceId: device.deviceId }, "lost connector calls could not be closed"),
        );
    closeLost();
    const again = setTimeout(closeLost, CONNECTOR_BRIDGE_LIMITS.deviceTimeoutMs + 5_000);
    again.unref();

    /**
     * A place among the calls that may wait for a person, or null when they are taken. Counted here, where every call of
     * the device passes, so calls that arrive together never share a place.
     */
    function holdPlace(lease: Lease): (() => void) | null {
      const { waitingPerPrompt, waitingPerDevice } = CONNECTOR_BRIDGE_LIMITS;
      if (lease.waiting >= waitingPerPrompt || waiting >= waitingPerDevice) return null;
      lease.waiting++;
      waiting++;
      let held = true;
      return () => {
        if (!held) return;
        held = false;
        lease.waiting--;
        waiting--;
      };
    }

    async function guard(tx: Tx) {
      try {
        await assertCurrentDeviceAuthority(tx, device);
        if (closed || !current()) throw new DeviceAuthorityLost(4409);
      } catch (error) {
        if (error instanceof DeviceAuthorityLost) {
          closed = true;
          for (const lease of leases.values()) lease.life.abort();
        }
        throw error;
      }
    }

    function detach(sessionId: string, promptId?: string) {
      const active = leases.get(sessionId);
      if (!active || (promptId && promptId !== active.promptId)) return;
      leases.delete(sessionId);
      active.life.abort();
      return active.grant.generation;
    }

    function retire(sessionId: string, notify = false, promptId?: string) {
      const generation = detach(sessionId, promptId);
      if (!generation) return;
      void core.db
        .withTenant(system, async (tx) => {
          await guard(tx);
          await sessions.retireConnectorGeneration(tx, device, sessionId, generation);
          await guard(tx);
          // Queued before the transaction ends, so a newer grant's frames always come after it.
          if (notify) send({ type: "connector.revoke", sessionId, generation });
        })
        .catch(() => {});
    }

    const live = (frame: ConnectorCallFrame, lease: Lease) =>
      !closed && current() && !lease.life.signal.aborted && leases.get(frame.sessionId) === lease;

    function reply(frame: ConnectorCallFrame, response: ConnectorCallResponse) {
      if (closed || !current()) return;
      const { sessionId, generation, promptId, requestId } = frame;
      send({ type: "connector.result", sessionId, generation, promptId, requestId, response });
    }

    async function run(frame: ConnectorCallFrame, lease: Lease, signal: AbortSignal) {
      const check = async (tx: Tx) => {
        await guard(tx);
        if (!live(frame, lease)) throw Error("Connector call retired");
      };
      let response: ConnectorCallResponse | undefined;
      try {
        response = await use.call({
          device,
          lease: frame,
          name: frame.name,
          arguments: frame.arguments,
          entries: lease.entries,
          check,
          holdPlace: () => holdPlace(lease),
          signal,
        });
        const answer = response;
        await core.db.withTenant(system, async (tx) => {
          await boundLockWait(tx);
          await check(tx);
          // The answer is the author's. It goes out only while the prompt may still act for them.
          const principal = await sessions.resolveConnectorPrincipal(tx, device, frame);
          await check(tx);
          reply(frame, principal ? answer : withheld(answer));
        });
      } catch {
        if (live(frame, lease)) reply(frame, withheld(response));
      }
    }

    return {
      offer(id, runtime) {
        if (closed || !current()) return null;
        const lease = leases.get(id);
        return {
          supported: !!capability?.runtimes.some((r) => r === runtime),
          current:
            lease && !lease.life.signal.aborted ? { promptId: lease.promptId, grant: lease.grant } : null,
        };
      },

      async grant(cmd) {
        const sessionId = cmd.workSessionId;
        const negotiated = capability;
        const forPrompt = cmd.kind === "prompt";
        if (closed || !current() || !sessionId || !(forPrompt || cmd.kind === "session.start")) return;
        const ready = async (tx: Tx) => {
          await guard(tx);
          if (negotiated !== capability) throw Error("Device capabilities changed");
        };
        // A steer is a `prompt` command too, but it never leads the turn, so no tools are minted for it.
        if (forPrompt && cmd.payload.delivery === "steer") return steered(cmd, sessionId, negotiated, ready);
        const previous = detach(sessionId);
        const principal = await core.db.withTenant(system, async (tx) => {
          await ready(tx);
          if (previous) await sessions.retireConnectorGeneration(tx, device, sessionId, previous);
          const next = forPrompt
            ? await sessions.grantConnectorGeneration(tx, device, cmd, negotiated)
            : await sessions.connectorStartPrincipal(tx, device, cmd, negotiated);
          await ready(tx);
          return next;
        });
        const minted = principal ? await mintOrNothing(principal) : null;
        try {
          return await core.db.withTenant(system, async (tx) => {
            if (principal && !minted && forPrompt)
              await sessions.retireConnectorGeneration(tx, device, sessionId, principal.generation);
            // Minting can take long enough for another connection to win. Install on this link only.
            await ready(tx);
            if (previous) send({ type: "connector.revoke", sessionId, generation: previous });
            if (principal && minted && forPrompt)
              leases.set(sessionId, {
                promptId: principal.promptId,
                grant: minted.grant,
                entries: minted.entries,
                calls: new Set(),
                pending: 0,
                waiting: 0,
                life: new AbortController(),
              });
            return minted?.grant;
          });
        } catch (error) {
          if (minted && leases.get(sessionId)?.grant.generation === minted.grant.generation)
            detach(sessionId);
          throw error;
        }
      },

      dispatch(frame, receivedAt) {
        if (closed || !current()) return;
        const lease = leases.get(frame.sessionId);
        if (!lease || lease.promptId !== frame.promptId || lease.grant.generation !== frame.generation)
          return reply(frame, { status: "unavailable" });
        // The first frame with this id is answered, once.
        if (lease.calls.has(frame.requestId)) return;
        if (lease.calls.size >= CONNECTOR_BRIDGE_LIMITS.leaseCalls) {
          reply(frame, { status: "unavailable" });
          return retire(frame.sessionId, true);
        }
        lease.calls.add(frame.requestId);
        const budget = CONNECTOR_BRIDGE_LIMITS.serverDeadlineMs - Math.max(0, Date.now() - receivedAt);
        if (lease.pending >= CONNECTOR_BRIDGE_LIMITS.inflight || budget <= 0)
          return reply(frame, { status: "unavailable" });
        lease.pending++;
        return run(frame, lease, AbortSignal.any([lease.life.signal, AbortSignal.timeout(budget)])).finally(
          () => {
            lease.pending--;
          },
        );
      },

      capabilities(value) {
        // An in-flight grant compares the negotiated object after its database wait: an identical report keeps it.
        if (JSON.stringify(value) === JSON.stringify(capability)) return;
        capability = value;
        for (const id of [...leases.keys()]) retire(id, true);
      },

      retire,

      close() {
        closed = true;
        clearTimeout(again);
        // Cleanup may follow a lost link: only the exact generation is cleared, and nobody is told.
        for (const id of [...leases.keys()]) {
          const generation = detach(id);
          if (generation)
            void core.db
              .withTenant(system, (tx) => sessions.retireConnectorGeneration(tx, device, id, generation))
              .catch(() => {});
        }
      },
    };

    /**
     * The running turn's own grant, for its author's own steer: the device keeps a grant only when a steer names its
     * generation. Any other steer ends the lease here, and on the device before the caller sends the steer's text.
     */
    async function steered(
      cmd: DeviceCommandRow,
      sessionId: string,
      negotiated: ConnectorBridgeCapability | undefined,
      ready: (tx: Tx) => Promise<void>,
    ): Promise<ConnectorBridgeGrant | undefined> {
      return core.db.withTenant(system, async (tx) => {
        await ready(tx);
        const kept = await sessions.grantConnectorGeneration(tx, device, cmd, negotiated);
        await ready(tx);
        const lease = leases.get(sessionId);
        if (lease && lease.promptId === kept?.promptId && lease.grant.generation === kept.generation)
          return lease.grant;
        const ended = detach(sessionId);
        for (const generation of new Set([ended, kept?.generation]))
          if (generation) await sessions.retireConnectorGeneration(tx, device, sessionId, generation);
        await ready(tx);
        if (ended) send({ type: "connector.revoke", sessionId, generation: ended });
        return undefined;
      });
    }

    /** No tools, or tools that could not be read: the prompt runs without the bridge. */
    async function mintOrNothing(principal: WorkPromptPrincipal): Promise<MintedGrant | null> {
      try {
        const minted = await use.mint(principal);
        return minted.grant.tools.length > 0 ? minted : null;
      } catch {
        core.log.warn({ workSessionId: principal.workSessionId }, "connector tools could not be prepared");
        return null;
      }
    }
  };
}

/** What a device learns of an answer it may not have: only whether the call may have run. */
const withheld = (response: ConnectorCallResponse | undefined): ConnectorCallResponse =>
  response?.status === "ok" || response?.status === "unknown"
    ? { status: "unknown" }
    : { status: "unavailable" };
