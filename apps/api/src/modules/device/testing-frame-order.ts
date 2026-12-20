import { eventually } from "../../testing-device";

// Let the actual old callback run after replacement, outside any database transaction.
// Once a frame owns the device lock, replacement must wait for its effect to finish.
export function holdFrame() {
  const gate = Promise.withResolvers<void>();
  let entered = false;
  let left = false;
  return {
    async run<T>(action: () => Promise<T>): Promise<T> {
      entered = true;
      try {
        await gate.promise;
        return await action();
      } finally {
        left = true;
      }
    },
    entered: () => eventually(async () => entered),
    release: () => gate.resolve(),
    finished: () => eventually(async () => left),
  };
}
