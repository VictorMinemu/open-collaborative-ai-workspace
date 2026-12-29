/**
 * The local echo of a click on a remote page (ADR-0153): a short ring where the person pressed, drawn at once, before the
 * page's own answer arrives as an image. Only the position is used, nothing is kept, and it never takes the pointer.
 */
export function pressMark(area: HTMLElement | null, at: { clientX: number; clientY: number }): void {
  if (!area || typeof area.animate !== "function") return;
  const box = area.getBoundingClientRect();
  const mark = document.createElement("span");
  mark.setAttribute("aria-hidden", "true");
  mark.dataset.pressMark = "";
  mark.className =
    "pointer-events-none absolute size-6 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-amber-500 bg-amber-500/20 dark:border-amber-400";
  mark.style.left = `${at.clientX - box.left - area.clientLeft}px`;
  mark.style.top = `${at.clientY - box.top - area.clientTop}px`;
  area.append(mark);
  const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const shown = mark.animate(
    still
      ? [{ opacity: 1 }, { opacity: 0 }]
      : [
          { opacity: 1, scale: 0.4 },
          { opacity: 0, scale: 1.4 },
        ],
    { duration: 350, easing: "ease-out" },
  );
  const remove = () => mark.remove();
  shown.onfinish = remove;
  shown.oncancel = remove;
}
