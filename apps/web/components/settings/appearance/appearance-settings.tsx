"use client";

import { ServerUnreachable } from "@/components/common/server-unreachable";
import { Skeleton } from "@/components/ui/skeleton";
import { lookOf, useSetAppearance } from "@/lib/appearance";
import { useMe } from "@/lib/queries";
import { AppearanceForm } from "./appearance-form";

/** Settings › Appearance: each choice is on the page at once and saved for the person, whatever computer they use. */
export function AppearanceSettings() {
  const me = useMe();
  const { mutate } = useSetAppearance();
  if (me.isPending) return <Skeleton className="h-[40rem] rounded-2xl" />;
  const appearance = me.data?.appearance;
  if (!appearance) {
    return (
      <ServerUnreachable
        title="Couldn't load your appearance"
        onRetry={() => void me.refetch()}
        retrying={me.isFetching}
      />
    );
  }
  const company = Object.values(appearance.company).some((v) => v !== null);
  return (
    <AppearanceForm
      value={appearance.person}
      fallback={lookOf({ ...appearance, person: { ...appearance.company } })}
      resetLabel={company ? "Use company default" : "Use default"}
      onChange={mutate}
    />
  );
}
