"use client";

import {
  DecideWorkAdmission,
  type Device,
  type DeviceList,
  IssueWorkHostGrant,
  Ok,
  RevokeWorkHostGrant,
  WorkAdmissionList,
  type WorkAdmissionReview,
  WorkHostGrant,
  WorkHostGrantList,
} from "@ocw/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { signedInMe, useMe } from "./queries";
import { checkoutViewer, currentCheckoutViewer, deviceListKey } from "./workzone-queries";

export function canHost(device: Pick<Device, "ownerUserId" | "revokedAt" | "viewerCan">, owner?: string) {
  return (
    device.ownerUserId === owner && !device.revokedAt && device.viewerCan?.includes("device.use") === true
  );
}

export function validHostGrants(id: string, list: WorkHostGrantList) {
  return list.grants.every((grant) => grant.deviceId === id && grant.keyGeneration === list.keyGeneration);
}

export type HostAction =
  | { kind: "decide"; request: WorkAdmissionReview; decision: "accept" | "reject" }
  | { kind: "issue"; input: IssueWorkHostGrant }
  | { kind: "revoke"; grant: WorkHostGrant };

function changed(): never {
  throw new Error("This device or request has changed.");
}

export async function hostChange(id: string, keyGeneration: number, action: HostAction) {
  const path = `/api/v1/devices/${id}/work-host-grants`;
  if (action.kind === "decide") {
    const { request, decision } = action;
    if (request.deviceId !== id || Date.parse(request.expiresAt) <= Date.now()) return changed();
    const body = DecideWorkAdmission.parse({ decision, expectedRevision: request.revision });
    await api.post(`/api/v1/work-admissions/${request.requestId}/decision`, { body, schema: Ok });
  } else if (action.kind === "issue") {
    const body = IssueWorkHostGrant.parse(action.input);
    if (body.keyGeneration !== keyGeneration) return changed();
    const grant = await api.post(path, { body, schema: WorkHostGrant });
    if (grant.deviceId !== id || grant.keyGeneration !== keyGeneration) return changed();
  } else {
    const { grant } = action;
    if (grant.deviceId !== id || grant.keyGeneration !== keyGeneration) return changed();
    const body = RevokeWorkHostGrant.parse({ keyGeneration, expectedRevision: grant.revision });
    await api.del(`${path}/${grant.id}`, { body, schema: Ok });
  }
}

/** The shared owner inbox has one query per sign-in. Each device needs its own live binding. */
export function useWorkHost(device: Device) {
  const qc = useQueryClient();
  const me = signedInMe(useMe({ enabled: false }));
  const viewer = checkoutViewer(me);
  const id = device.id;
  const ownerKey = ["wz", "host", viewer] as const;
  const requestKey = [...ownerKey, "requests"] as const;
  const grantKey = [...ownerKey, "grants", id] as const;
  const current = () => {
    if (!viewer || !me || currentCheckoutViewer(qc) !== viewer) return false;
    const key = deviceListKey(me.organization.id, me.user.id, me.sessionId);
    const row = qc.getQueryData<DeviceList>(key)?.devices.find((d) => d.id === id);
    return !!row && canHost(row, me.user.id);
  };
  const options = {
    enabled: !!viewer && canHost(device, me?.user.id),
    gcTime: 0,
    staleTime: 0,
    retry: false,
    refetchOnWindowFocus: true,
  };
  const grants = useQuery({
    ...options,
    queryKey: grantKey,
    refetchInterval: 15000,
    queryFn: async ({ signal }) => {
      const list = await api.get(`/api/v1/devices/${id}/work-host-grants`, {
        schema: WorkHostGrantList,
        signal,
      });
      if (signal.aborted || !current() || !validHostGrants(id, list)) return changed();
      return list;
    },
  });
  const requests = useQuery({
    ...options,
    queryKey: requestKey,
    refetchInterval: 4000,
    queryFn: async ({ signal }) => {
      const list = await api.get("/api/v1/work-admissions", { schema: WorkAdmissionList, signal });
      if (signal.aborted || !viewer || currentCheckoutViewer(qc) !== viewer) return changed();
      return list;
    },
  });
  const refresh = () => qc.invalidateQueries({ queryKey: ownerKey });
  const change = useMutation({
    gcTime: 0,
    retry: false,
    mutationFn: async (action: HostAction) => {
      const binding = qc.getQueryData<WorkHostGrantList>(grantKey);
      if (!current() || !binding || binding.keyGeneration !== grants.data?.keyGeneration || grants.isError)
        return changed();
      if (action.kind === "decide") {
        const pending = qc.getQueryData<ReturnType<typeof WorkAdmissionList.parse>>(requestKey)?.requests;
        if (
          requests.isError ||
          !pending?.some(
            (r) =>
              r.requestId === action.request.requestId &&
              r.revision === action.request.revision &&
              r.deviceId === id,
          )
        )
          return changed();
      }
      await hostChange(id, binding.keyGeneration, action);
      if (!current()) return changed();
    },
    onSettled: refresh,
  });
  return { grants, requests, change, refresh, viewer };
}
