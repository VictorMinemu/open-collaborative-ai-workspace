import { type CoordinationCase, CoordinationInbox } from "@ocw/contracts";
import { useInfiniteQuery } from "@tanstack/react-query";
import { createContext } from "react";
import { api } from "@/lib/api";

export function useCoordinationInbox(scope: string, can: boolean) {
  return useInfiniteQuery({
    queryKey: ["coordination", scope],
    initialPageParam: 0,
    getNextPageParam: (page: CoordinationInbox, pages: CoordinationInbox[]) =>
      page.more ? pages.length : undefined,
    queryFn: ({ signal, pageParam }) =>
      api.get(`/api/v1/coordination?page=${pageParam}`, { schema: CoordinationInbox, signal }),
    enabled: can,
    retry: false,
    gcTime: 0,
    refetchInterval: 30000,
  });
}

// A recipe can only project the open desk. It cannot start another background query.
export const WidgetInbox = createContext<{
  scope: string;
  people: readonly { userId: string; displayName: string }[];
  items: readonly CoordinationCase[];
  at: number;
  loading: boolean;
  more: boolean;
  busy: boolean;
  load: () => void;
} | null>(null);
