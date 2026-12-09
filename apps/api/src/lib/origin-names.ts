import type { MessageOrigin, TurnOriginKind } from "@ocw/contracts";
import type { Tx } from "@ocw/db";

/**
 * Seam between the chat module and the modules that own the sources behind origin chips (07.23 D-07, R8; AGS-06), so
 * chat imports neither automation nor work-session (AGENTS.md module rule). Each owning module registers, once, the
 * resolver of its kind: given a viewer and a batch of source ids it answers, per id it knows, the source's name when
 * THAT viewer may read the source (its own read decision) and null otherwise, plus how an automation ran (`trigger`,
 * kind-level: the kind-only chip says "From a scheduled task"). Chat calls `resolve` from its per-viewer REST reads
 * and `GET /api/v1/origins` only; names never travel on realtime frames (Pitfall 10).
 *
 * Each kind runs in its own savepoint: a resolver that throws names nothing for its refs (logged by kind and error
 * code, never a name or a message) and the read goes on, its transaction intact.
 */

export type OriginTrigger = NonNullable<MessageOrigin["trigger"]>;

/** What a resolver answers for one source id: the name only when the viewer reads the source. */
export interface OriginNameResult {
  name: string | null;
  trigger?: OriginTrigger;
}

/**
 * The owning module's batched read decision. `refIds` are distinct; ids it does not answer (gone, another tenant) get
 * no name. Runs inside the viewer's tenant transaction (RLS applies).
 */
export type OriginNameResolver = (
  tx: Tx,
  viewerUserId: string,
  refIds: string[],
) => Promise<Map<string, OriginNameResult>>;

export interface OriginRef {
  kind: TurnOriginKind;
  refId: string;
}

export interface OriginNames {
  /** One resolver per kind, registered by the module that owns the source (a second one is a wiring bug). */
  register(kind: TurnOriginKind, resolver: OriginNameResolver): void;
  has(kind: TurnOriginKind): boolean;
  /** One call per kind with its distinct ids; the answer by kind, then by ref id. */
  resolve(
    tx: Tx,
    viewerUserId: string,
    refs: readonly OriginRef[],
  ): Promise<Map<TurnOriginKind, Map<string, OriginNameResult>>>;
}

export function createOriginNames(opts: { log: { warn(obj: object, msg: string): void } }): OriginNames {
  const resolvers = new Map<TurnOriginKind, OriginNameResolver>();
  return {
    register(kind, resolver) {
      if (resolvers.has(kind)) throw new Error(`origin name resolver for "${kind}" is already registered`);
      resolvers.set(kind, resolver);
    },
    has: (kind) => resolvers.has(kind),
    async resolve(tx, viewerUserId, refs) {
      const byKind = new Map<TurnOriginKind, Set<string>>();
      for (const { kind, refId } of refs) {
        if (!resolvers.has(kind)) continue;
        const ids = byKind.get(kind) ?? new Set<string>();
        ids.add(refId);
        byKind.set(kind, ids);
      }
      const out = new Map<TurnOriginKind, Map<string, OriginNameResult>>();
      for (const [kind, set] of byKind) {
        const resolver = resolvers.get(kind);
        if (!resolver) continue;
        const ids = [...set];
        try {
          // A savepoint per kind: a failing resolver must not abort the read's transaction.
          const found = await tx.transaction((sp) => resolver(sp as unknown as Tx, viewerUserId, ids));
          const kept = new Map<string, OriginNameResult>();
          for (const id of ids) {
            const r = found.get(id);
            if (r) kept.set(id, r);
          }
          out.set(kind, kept);
        } catch (err) {
          const code = (err as { code?: unknown } | null)?.code;
          opts.log.warn(
            { kind, code: typeof code === "string" ? code : "resolver_error" },
            "origin names: a resolver failed; its sources show their kind only",
          );
        }
      }
      return out;
    },
  };
}
