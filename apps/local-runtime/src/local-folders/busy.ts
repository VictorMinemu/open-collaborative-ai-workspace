import type { Gates } from "../maintenance/all-gates.js";
import { FolderFault } from "./native.js";

/** Pending transitions keep every runtime gate busy. An inert result does not. */
export class FolderBusy {
  private active = 0;
  private readonly pending = new Set<string>();
  get count() {
    return this.active + this.pending.size;
  }
  hold(id: string) {
    this.pending.add(id);
  }
  release(id: string) {
    this.pending.delete(id);
  }
  async run<T>(gates: Gates, work: () => Promise<T>) {
    if (!gates.size || [...gates.values()].some((gate) => !gate.isOpen)) throw new FolderFault("busy");
    return this.track(work);
  }
  async track<T>(work: () => Promise<T>) {
    this.active++;
    try {
      return await work();
    } finally {
      this.active--;
    }
  }
}
