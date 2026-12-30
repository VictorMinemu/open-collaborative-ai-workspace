import { PointerSensor } from "@dnd-kit/react";

type PointerOptions = NonNullable<Parameters<typeof PointerSensor.configure>[0]>;
type Activation = Extract<
  NonNullable<PointerOptions["activationConstraints"]>,
  (...args: never[]) => unknown
>;
type Source = Parameters<Activation>[1];

/**
 * When a press becomes a drag, the same on boards and in the sidebar. Touch keeps dnd-kit's default (hold 250 ms, 5 px
 * tolerance), so a swipe scrolls. Mouse and pen take only the distance part of the default for a press off the handle
 * (5 px): the default's 200 ms hold would turn a slow click into a drag.
 */
export const dragActivation: Activation = (event, source) => {
  const base = PointerSensor.defaults.activationConstraints;
  if (typeof base !== "function") return base;
  if (event.pointerType === "touch") return base(event, source);
  const offHandle = base(event, { handle: undefined, element: source.element } as unknown as Source);
  return offHandle && offHandle.length > 1 ? offHandle.slice(-1) : offHandle;
};
