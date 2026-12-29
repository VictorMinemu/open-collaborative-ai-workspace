/**
 * ADR-0163: makes a person's text size reach the sizes written in px. Sizes in rem follow the root's font size by
 * themselves; Tailwind's `text-[13px]` and `leading-[18px]` do not, so their value is multiplied by the same scale here,
 * once, for the browser build and the desktop's. The scale is 1 unless a person or a company chose another size.
 */
const PROPERTIES = new Set(["font-size", "line-height", "--tw-leading"]);
const PX = /^(\d*\.?\d+)px$/;

export const textScale = () => ({
  postcssPlugin: "ocw-text-scale",
  Declaration(decl) {
    if (!PROPERTIES.has(decl.prop) || !PX.test(decl.value)) return;
    decl.value = `calc(${decl.value} * var(--ocw-text-scale, 1))`;
  },
});
textScale.postcss = true;
