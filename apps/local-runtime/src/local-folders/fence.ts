import { join } from "node:path";
import { FOLDER_LIMITS } from "@ocw/contracts";
import { z } from "zod";
import { FolderFault } from "./native.js";
import { loadState, ordered, saveState } from "./state.js";

const Key = z.strictObject({ folderId: z.uuid(), generation: z.int().positive(), preparationId: z.uuid() });
export type FenceKey = z.infer<typeof Key>;
const State = Key.extend({
  status: z.enum(["active", "closing", "stopped", "released"]),
  deadline: z.int().nonnegative(),
  sessionId: z.uuid().optional(),
});
type State = z.infer<typeof State>;
const matches = (s: State, k: FenceKey) =>
  s.generation === k.generation && s.preparationId === k.preparationId && s.folderId === k.folderId;
/** Never reconstruct a live grant from a heartbeat or a session status. */
export class FolderFence {
  constructor(private readonly directory: string) {}
  private name(k: FenceKey) {
    return "generation-" + Key.parse(k).folderId + ".json";
  }
  read(k: FenceKey) {
    return loadState(this.directory, this.name(k), State);
  }
  private transition(
    k: FenceKey,
    fn: (previous: State | null, save: (value: State) => Promise<void>) => Promise<void>,
  ) {
    const name = this.name(k);
    return ordered(join(this.directory, name), async () =>
      fn(await this.read(k), (s) => saveState(this.directory, name, State.parse(s))),
    );
  }
  async assertActive(k: FenceKey) {
    const s = await this.read(k);
    if (!s || !matches(s, k) || s.status !== "active" || s.deadline <= Date.now())
      throw new FolderFault("stale");
    return s;
  }
  admit(k: FenceKey, deadline: number) {
    return this.transition(k, async (prev, save) => {
      if (deadline <= Date.now()) throw new FolderFault("expired");
      if (prev && matches(prev, k) && prev.status === "active" && prev.deadline > Date.now()) return;
      if (prev && (prev.generation >= k.generation || prev.status !== "released"))
        throw new FolderFault("busy");
      await save({ ...k, status: "active", deadline });
    });
  }
  /** Only a live authenticated first start converts the staging timeout
   * into the shorter execution deadline. A persisted binding is evidence
   * of a possible prior writer, never permission to launch again. */
  bind(k: FenceKey, sessionId: string, deadline: number) {
    return this.transition(k, async (prev, save) => {
      if (
        !prev ||
        !matches(prev, k) ||
        prev.sessionId ||
        prev.status !== "active" ||
        prev.deadline <= Date.now() ||
        deadline <= Date.now() ||
        deadline > Date.now() + FOLDER_LIMITS.executionMs
      )
        throw new FolderFault("stale");
      await save({ ...prev, sessionId, deadline });
    });
  }
  renew(k: FenceKey, deadline: number) {
    return this.transition(k, async (prev, save) => {
      if (
        !prev ||
        !matches(prev, k) ||
        prev.status !== "active" ||
        prev.deadline <= Date.now() ||
        deadline <= prev.deadline ||
        deadline > Date.now() + (prev.sessionId ? FOLDER_LIMITS.executionMs : 60_000)
      )
        throw new FolderFault("stale");
      await save({ ...prev, deadline });
    });
  }
  // The closing marker always wins over a later publication, even if the
  // supervisor still has to drain a materializer or reconnect to its group.
  beginClose(k: FenceKey, authoritativeFirst = false, sessionId?: string | null) {
    return this.transition(k, async (prev, save) => {
      if (!prev || !matches(prev, k)) {
        if (!authoritativeFirst || (prev && (prev.status !== "released" || prev.generation >= k.generation)))
          throw new FolderFault("stale");
      } else {
        if (sessionId !== undefined && prev.sessionId && prev.sessionId !== sessionId)
          throw new FolderFault("stale");
        if (prev.status !== "active") {
          if (sessionId && !prev.sessionId && authoritativeFirst && prev.status !== "released")
            await save({ ...prev, sessionId });
          return;
        }
      }
      const bound = prev && matches(prev, k) ? prev.sessionId : undefined;
      await save({
        ...k,
        ...(bound || sessionId ? { sessionId: bound ?? sessionId ?? undefined } : {}),
        status: "closing",
        deadline: 0,
      });
    });
  }
  async publish(k: FenceKey, work: () => Promise<void>) {
    return this.transition(k, async (prev) => {
      if (!prev || !matches(prev, k) || prev.status !== "active" || prev.deadline <= Date.now())
        throw new FolderFault("stale");
      await work();
    });
  }
  /** authoritativeFirst is only set after fetching the exact closure from the authenticated service endpoint. */
  close(k: FenceKey, quiesce: () => Promise<boolean>, authoritativeFirst = false) {
    return this.transition(k, async (prev, save) => {
      if (!prev || !matches(prev, k)) {
        if (!authoritativeFirst || (prev && (prev.status !== "released" || prev.generation >= k.generation)))
          throw new FolderFault("stale");
      } else if (prev.status === "stopped" || prev.status === "released") return;
      await save({
        ...k,
        ...(prev?.sessionId && matches(prev, k) ? { sessionId: prev.sessionId } : {}),
        status: "closing",
        deadline: 0,
      });
      if (!(await quiesce())) throw new FolderFault("busy");
      await save({
        ...k,
        ...(prev?.sessionId && matches(prev, k) ? { sessionId: prev.sessionId } : {}),
        status: "stopped",
        deadline: 0,
      });
    });
  }
  release(k: FenceKey) {
    return this.transition(k, async (prev, save) => {
      if (!prev || !matches(prev, k) || (prev.status !== "stopped" && prev.status !== "released"))
        throw new FolderFault("busy");
      await save({ ...prev, status: "released" });
    });
  }
}
