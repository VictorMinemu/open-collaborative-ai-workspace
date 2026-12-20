// Android can keep reporting "active" while its notification shade covers the window.
// Re-entry requires both foreground state and focus, regardless of their event order.
export function appVisibility(inForeground: () => boolean) {
  let focused = true;
  return {
    active: () => focused && inForeground(),
    blur: () => {
      focused = false;
    },
    focus: () => {
      focused = true;
    },
  };
}

export interface TapSource {
  pending(): Promise<boolean>;
  clear(): void | Promise<void>;
  listen(invalidate: () => void): () => void;
}
type Gate = { pause(): void; wake(): Promise<void> };

// A notification is only an invalidation signal. Do not inspect action IDs,
// account hints, paths, resource IDs or the originating notification content.
export function listenForInbox(source: TapSource, active: () => boolean, gate: Gate) {
  let closed = false;
  let seen = false;
  const invalidate = () => {
    if (closed) return;
    seen = true;
    gate.pause();
    if (active()) void gate.wake();
    try {
      void Promise.resolve(source.clear()).catch(() => {});
    } catch {
      // Another tap can only return to the same neutral gate.
    }
  };
  const remove = source.listen(invalidate);
  void source
    .pending()
    .then((present) => {
      if (present && !seen) invalidate();
    })
    .catch(() => {});
  return () => {
    closed = true;
    remove();
  };
}
