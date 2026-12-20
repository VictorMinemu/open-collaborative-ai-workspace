/** Runs in the sheet. Return a tap point only after the controlled phone has drawn its measured viewport.
 * A previous desktop thumbnail can still be visible while the resize is in flight. */
export function phoneTapPoint(frame: Element, at: { x: number; y: number; context: string }) {
  const view = frame.closest('[data-testid="live-view"]');
  const area = frame.closest('[data-testid="live-full-area"]');
  const image = frame.querySelector("img");
  if (
    !frame.isConnected ||
    frame.getAttribute("data-controlling") !== "true" ||
    view?.getAttribute("data-state") !== "controlling" ||
    view.getAttribute("data-context") !== at.context ||
    !area ||
    !image?.complete
  )
    return null;

  const bounds = area.getBoundingClientRect();
  const width = Math.round(bounds.width);
  const height = Math.round(bounds.height);
  if (
    image.naturalWidth !== width ||
    image.naturalHeight !== height ||
    !(at.x >= 0 && at.x < width && at.y >= 0 && at.y < height)
  )
    return null;

  // Use the drawn, centered object-contain rectangle, then check the actual touch receiver.
  const rect = image.getBoundingClientRect();
  const scale = Math.min(rect.width / width, rect.height / height);
  if (!(scale > 0)) return null;
  const x = rect.left + (rect.width - width * scale) / 2 + at.x * scale;
  const y = rect.top + (rect.height - height * scale) / 2 + at.y * scale;
  return frame.ownerDocument.elementFromPoint(x, y) === frame ? { x, y } : null;
}
