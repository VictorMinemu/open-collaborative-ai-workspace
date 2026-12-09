"use client";

import { WorkProjectCreationTargets } from "@ocw/contracts";
import { useQuery } from "@tanstack/react-query";
import { api } from "./api";

/**
 * Creating a team project with its first folder on a device (07.22 D-04…D-08, UI-SPEC § 1.8, § 2). The API decides
 * where the viewer may create (servers they may use and their own desktop device, switched on, with a projects folder
 * set up); the browser renders what it returns and never filters for access. Plan 20 adds the create call here.
 */
export const wpcKeys = {
  all: ["wp", "creation"] as const,
  targets: ["wp", "creation", "targets"] as const,
};

/** `GET /work-projects/creation-targets`: the devices the viewer may create a project on, and the allowed Git sites. */
export function useCreationTargets(enabled = true) {
  return useQuery({
    queryKey: wpcKeys.targets,
    queryFn: ({ signal }) =>
      api.get("/api/v1/work-projects/creation-targets", { schema: WorkProjectCreationTargets, signal }),
    enabled,
  });
}
