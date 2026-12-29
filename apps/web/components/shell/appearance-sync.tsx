"use client";

import type { MeResponse } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useTheme } from "next-themes";
import { useEffect, useLayoutEffect, useRef } from "react";
import {
  cachedAppearance,
  keepAppearance,
  lookOf,
  paint,
  paintedOf,
  paintTheme,
  themeToAdopt,
  useSetAppearance,
} from "@/lib/appearance";
import { APPEARANCE_CACHE } from "@/lib/appearance-boot";
import { queryKeys } from "@/lib/queries";

/**
 * Keeps the page's look equal to what `/me` says (ADR-0163). It listens to the query cache, not to a render, so a new
 * answer is painted before the components that read it: no frame shows new data in an old look. Signing out keeps the
 * last look on the sign-in page. Another window of this browser that changed it makes this one read `/me` again.
 */
export function AppearanceSync() {
  const qc = useQueryClient();
  const { setTheme } = useTheme();
  const { mutate } = useSetAppearance();
  const themeRef = useRef(setTheme);
  themeRef.current = setTheme;

  useLayoutEffect(() => {
    const cached = cachedAppearance();
    if (cached) paint(cached);
    let last: MeResponse["appearance"];
    const apply = () => {
      const appearance = qc.getQueryData<MeResponse>(queryKeys.me)?.appearance;
      // An older server says nothing about looks: the browser keeps its own, as before.
      if (!appearance || appearance === last) return;
      last = appearance;
      const adopted = themeToAdopt(appearance);
      const painted = paintedOf({ ...lookOf(appearance), ...(adopted ? { theme: adopted } : {}) });
      paint(painted);
      paintTheme(painted.theme);
      keepAppearance(painted);
      themeRef.current(painted.theme);
      if (adopted) mutate({ theme: adopted });
    };
    apply();
    return qc.getQueryCache().subscribe((event) => {
      if (event.type === "updated" && event.query.queryKey[0] === queryKeys.me[0]) apply();
    });
  }, [qc, mutate]);

  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === APPEARANCE_CACHE) void qc.invalidateQueries({ queryKey: queryKeys.me });
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [qc]);

  return null;
}
