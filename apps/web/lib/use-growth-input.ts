"use client";
import { type SyntheticEvent, useCallback, useEffect, useRef, useState } from "react";
import {
  chatInput,
  classifyInput,
  type DraftOrigin,
  type FeedbackChoice,
  type FeedbackSelection,
  stillAvailable,
  workInput,
} from "./growth-input";

const empty: readonly FeedbackChoice[] = [];
/** One enum and two transient input-mode flags. Drafts that survived an identity switch are never reclassified. */
export function useGrowthInput(key: string, choices: readonly FeedbackChoice[] = empty) {
  const source = useRef<DraftOrigin>("new");
  const keyboard = useRef(false);
  const composition = useRef(false);
  const identity = useRef(key);
  const [excluded, setExcluded] = useState(false);
  const [selected, setSelected] = useState<FeedbackSelection | null>(null);
  const exclude = useCallback(() => {
    source.current = "excluded";
    setExcluded(true);
    setSelected(null);
  }, []);
  const reset = useCallback(() => {
    source.current = "new";
    keyboard.current = false;
    composition.current = false;
    setExcluded(false);
    setSelected(null);
  }, []);
  const changed = key !== identity.current;
  const lost = selected !== null && !stillAvailable(selected, choices);
  useEffect(() => {
    if (changed) {
      identity.current = key;
      if (source.current === "new") reset();
      else exclude();
    } else if (lost) exclude();
  }, [changed, key, lost, reset, exclude]);
  function change(native: Event) {
    source.current =
      typeof InputEvent !== "undefined" && native instanceof InputEvent
        ? classifyInput(source.current, native, keyboard.current, composition.current)
        : "excluded";
    if (source.current === "excluded") exclude();
  }
  function origin(hasFiles: boolean) {
    return hasFiles || changed || lost ? ("excluded" as const) : source.current;
  }
  return {
    change,
    exclude,
    reset,
    fields: {
      onKeyDownCapture: (event: SyntheticEvent) => {
        keyboard.current = event.nativeEvent.isTrusted;
      },
      onKeyUpCapture: () => {
        keyboard.current = false;
      },
      onBlurCapture: () => {
        keyboard.current = false;
        composition.current = false;
      },
      onCompositionStart: (event: SyntheticEvent) => {
        composition.current = event.nativeEvent.isTrusted;
      },
      onCompositionEnd: () => {
        composition.current = false;
      },
      onPasteCapture: exclude,
      onDropCapture: exclude,
      onCutCapture: exclude,
    },
    selector: { choices: excluded || changed || lost ? empty : choices, selected, onChange: setSelected },
    chat: (hasFiles = false) => chatInput(origin(hasFiles), selected, choices),
    work: (hasFiles = false) => workInput(origin(hasFiles), selected, choices),
  };
}
