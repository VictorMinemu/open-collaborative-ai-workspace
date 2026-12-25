"use client";

import {
  AccountPoolPreview,
  AccountPoolView,
  type AddClaudeTokenRequest,
  ClaudeSignInStart,
  type CompleteClaudeSignInRequest,
  type CompleteServerChatgptSignInRequest,
  DeviceSignIn,
  type DeviceSignInState,
  EventTypes,
  Ok,
  PoolAccount,
  PoolAlertEvent,
  PoolAlertList,
  PoolPolicy,
  type PoolProvider,
  type ProviderAuthState,
  ProviderAuthStatus,
  ServerChatgptSignInStart,
  type StartClaudeSignInRequest,
  type StartDeviceSignInRequest,
  type StartServerChatgptSignInRequest,
  topic,
  type UpdatePoolAccountRequest,
  type UpdatePoolPolicyRequest,
} from "@ocw/contracts";
import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api, isApiError } from "./api";
import { botKeys } from "./bots-queries";
import { useMe } from "./queries";
import { useTopic } from "./realtime";

/**
 * The subscription account pool (Phase 07.18). Members read only the preview: what a new Work Zone session on a device
 * would run on (the pool and its strategy, the device's own login, or nothing ready), with no label, id or token
 * (D-11, PD-19). Settings › Account pool (admins, `provider.manage`) reads the whole view and writes through the
 * admin routes; the API decides every write and never returns a token.
 */
export const poolKeys = {
  all: ["account-pool"] as const,
  view: ["account-pool", "view"] as const,
  /** 07.13.1.1.1 (D-08): the accounts an admin must act on (the banner on every page). */
  alerts: ["account-pool", "alerts"] as const,
  previews: ["account-pool", "preview"] as const,
  preview: (deviceId: string) => ["account-pool", "preview", deviceId] as const,
  /** The ChatGPT sign-in for bots this admin started (the Models sign-in route with `poolAccount`). */
  botSignIn: ["account-pool", "sign-in", "bots"] as const,
  deviceSignIn: (deviceId: string) => ["account-pool", "sign-in", "device", deviceId] as const,
};

function noRetryOn4xx(failureCount: number, err: unknown): boolean {
  if (isApiError(err) && err.status >= 400 && err.status < 500) return false;
  return failureCount < 1;
}

/** `GET /account-pool/preview?deviceId=` for the chosen device; disabled without one. */
export function useAccountPoolPreview(deviceId: string | null, sharedFolderId?: string) {
  return useQuery({
    enabled: !!deviceId,
    queryKey: [...poolKeys.preview(deviceId ?? ""), ...(sharedFolderId ? [sharedFolderId] : [])],
    queryFn: ({ signal }) =>
      api.get(
        `/api/v1/account-pool/preview?deviceId=${encodeURIComponent(deviceId ?? "")}${sharedFolderId ? `&projectId=${encodeURIComponent(sharedFolderId)}` : ""}`,
        {
          schema: AccountPoolPreview,
          signal,
        },
      ),
    staleTime: 15_000,
    // A 404 (a device the caller may no longer use) or an older API without the route: no line, the start decides.
    retry: false,
  });
}

// ---- admins: Settings › Account pool (D-10, PD-19) ----

/** `GET /account-pool`: both providers' policy and accounts. */
export function useAccountPool(enabled: boolean) {
  return useQuery({
    enabled,
    queryKey: poolKeys.view,
    queryFn: ({ signal }) => api.get("/api/v1/account-pool", { schema: AccountPoolView, signal }),
    retry: noRetryOn4xx,
  });
}

// ---- admins: pool alerts on every page (07.13.1.1.1, D-08) ----

/** `GET /account-pool/alerts`: accounts needing a new sign-in, Claude tokens expiring or expired. Admins only. */
export function usePoolAlerts(enabled: boolean) {
  return useQuery({
    enabled,
    queryKey: poolKeys.alerts,
    queryFn: ({ signal }) => api.get("/api/v1/account-pool/alerts", { schema: PoolAlertList, signal }),
    retry: noRetryOn4xx,
    staleTime: 60_000,
  });
}

/** The label of a pool account this page already knows (the alerts, else Settings' view); null otherwise. */
function knownLabel(qc: QueryClient, accountId: string): string | null {
  const alerts = qc.getQueryData<PoolAlertList>(poolKeys.alerts)?.alerts ?? [];
  const fromAlerts = alerts.find((a) => a.accountId === accountId)?.label;
  if (fromAlerts) return fromAlerts;
  const view = qc.getQueryData<AccountPoolView>(poolKeys.view);
  const accounts = [...(view?.claude?.accounts ?? []), ...(view?.chatgpt?.accounts ?? [])];
  return accounts.find((a) => a.id === accountId)?.label ?? null;
}

/**
 * One `account_pool.alert` frame (strictly parsed; anything else is ignored): it only re-reads the alerts and the pool
 * over REST, which decide what is shown (T-07.13.1.1.1-08-03). A needed sign-in also shows one toast, after the re-read
 * so it can name the account, with Reconnect.
 */
export async function onPoolAlertFrame(
  qc: QueryClient,
  type: string,
  data: unknown,
  onReconnect: (accountId: string) => void,
): Promise<void> {
  if (type !== EventTypes.accountPoolAlert) return;
  const parsed = PoolAlertEvent.safeParse(data);
  if (!parsed.success) return;
  const { accountId, reason } = parsed.data;
  await refreshPool(qc).catch(() => undefined);
  if (reason !== "needs_sign_in") return;
  // Review LO-02: the frame is durable (replayed on reconnect); only an account the re-read list still shows as needing
  // a sign-in gets the toast, never one that was fixed since. A list this page never loaded cannot tell: shown.
  const current = qc.getQueryData<PoolAlertList>(poolKeys.alerts)?.alerts;
  if (current && !current.some((a) => a.accountId === accountId && a.reason === "needs_sign_in")) return;
  const label = knownLabel(qc, accountId) ?? "A pool account";
  toast.error(`${label} needs a new sign-in`, {
    id: `pool-alert-${accountId}`,
    action: { label: "Reconnect", onClick: () => onReconnect(accountId) },
  });
}

/** The admin's `user:` topic carries `account_pool.alert` (durable, `provider.manage` holders only). */
export function usePoolAlertsRealtime(enabled: boolean, onReconnect: (accountId: string) => void) {
  const qc = useQueryClient();
  const me = useMe({ enabled: false });
  const userId = me.data?.user.id ?? null;
  useTopic(enabled && userId ? topic("user", userId) : null, (frame) => {
    if (frame.op === "ev") void onPoolAlertFrame(qc, frame.type, frame.data, onReconnect);
  });
}

/** Every pool change re-reads the view and the members' previews (which account a new session would use). */
function refreshPool(qc: QueryClient) {
  return qc.invalidateQueries({ queryKey: poolKeys.all });
}

/** `POST /account-pool/claude/accounts`: the token goes once, in the body, and is never returned (PD-22). */
export function addClaudeAccountMutation(qc: QueryClient) {
  return {
    mutationFn: (body: AddClaudeTokenRequest) =>
      api.post("/api/v1/account-pool/claude/accounts", { body, schema: PoolAccount }),
    onSuccess: () => refreshPool(qc),
  };
}

export function useAddClaudeAccount() {
  const qc = useQueryClient();
  return useMutation(addClaudeAccountMutation(qc));
}

/**
 * 07.18-19 R3.1 "Connect a Claude account": `POST /account-pool/claude/sign-ins` answers Anthropic's sign-in page
 * (the API keeps the PKCE verifier); `accountId` replaces that account's token instead of adding one.
 */
export function startClaudeSignInMutation() {
  return {
    mutationFn: (body: StartClaudeSignInRequest) =>
      api.post("/api/v1/account-pool/claude/sign-ins", { body, schema: ClaudeSignInStart }),
  };
}

export function useStartClaudeSignIn() {
  return useMutation(startClaudeSignInMutation());
}

/** `POST /account-pool/claude/sign-ins/complete`: the pasted code goes once; the account comes back, never a token. */
export function completeClaudeSignInMutation(qc: QueryClient) {
  return {
    mutationFn: (body: CompleteClaudeSignInRequest) =>
      api.post("/api/v1/account-pool/claude/sign-ins/complete", { body, schema: PoolAccount }),
    onSuccess: () => refreshPool(qc),
  };
}

export function useCompleteClaudeSignIn() {
  const qc = useQueryClient();
  return useMutation(completeClaudeSignInMutation(qc));
}

/**
 * 07.18.1 (D-08) "For the Work Zone": `POST /account-pool/chatgpt/server-sign-ins` answers OpenAI's sign-in page (the
 * API keeps the PKCE verifier and state). `accountId` signs that `server_chatgpt` account in again (Reconnect);
 * `redirectPort` is the desktop app's one-shot loopback listener.
 */
export function startServerChatgptSignInMutation() {
  return {
    mutationFn: (body: StartServerChatgptSignInRequest) =>
      api.post("/api/v1/account-pool/chatgpt/server-sign-ins", { body, schema: ServerChatgptSignInStart }),
  };
}

export function useStartServerChatgptSignIn() {
  return useMutation(startServerChatgptSignInMutation());
}

/**
 * `POST /account-pool/chatgpt/server-sign-ins/complete`: the flow id, the pasted 127.0.0.1 address and (a new account)
 * its label go once; the account comes back, never a token. Re-reads the pool and its alerts.
 */
export function completeServerChatgptSignInMutation(qc: QueryClient) {
  return {
    mutationFn: (body: CompleteServerChatgptSignInRequest) =>
      api.post("/api/v1/account-pool/chatgpt/server-sign-ins/complete", { body, schema: PoolAccount }),
    onSuccess: () => refreshPool(qc),
  };
}

export function useCompleteServerChatgptSignIn() {
  const qc = useQueryClient();
  return useMutation(completeServerChatgptSignInMutation(qc));
}

/** Replace one account in the cached view (both providers; ids are unique). */
function patchAccount(
  view: AccountPoolView | undefined,
  id: string,
  change: (a: PoolAccount) => PoolAccount,
): AccountPoolView | undefined {
  if (!view) return view;
  const map = (p: AccountPoolView["claude"]) => ({
    ...p,
    accounts: p.accounts.map((a) => (a.id === id ? change(a) : a)),
  });
  return { claude: map(view.claude), chatgpt: map(view.chatgpt) };
}

/**
 * `PATCH /account-pool/accounts/:id` (label, enabled, weight, a new token). Optimistic only for the on/off switch,
 * rolled back when the API refuses; the answer replaces the row (the API decides its status).
 */
export function updatePoolAccountMutation(qc: QueryClient) {
  return {
    mutationFn: ({ id, body }: { id: string; body: UpdatePoolAccountRequest }) =>
      api.patch(`/api/v1/account-pool/accounts/${id}`, { body, schema: PoolAccount }),
    onMutate: async ({ id, body }: { id: string; body: UpdatePoolAccountRequest }) => {
      if (body.enabled === undefined) return { previous: undefined };
      await qc.cancelQueries({ queryKey: poolKeys.view });
      const previous = qc.getQueryData<AccountPoolView>(poolKeys.view);
      const enabled = body.enabled;
      qc.setQueryData(
        poolKeys.view,
        patchAccount(previous, id, (a) => ({ ...a, enabled })),
      );
      return { previous };
    },
    onError: (
      _err: unknown,
      _vars: { id: string; body: UpdatePoolAccountRequest },
      ctx: { previous: AccountPoolView | undefined } | undefined,
    ) => {
      if (ctx?.previous) qc.setQueryData(poolKeys.view, ctx.previous);
    },
    onSuccess: (account: PoolAccount) => {
      qc.setQueryData(
        poolKeys.view,
        patchAccount(qc.getQueryData<AccountPoolView>(poolKeys.view), account.id, () => account),
      );
      void qc.invalidateQueries({ queryKey: poolKeys.previews });
    },
  };
}

export function useUpdatePoolAccount() {
  const qc = useQueryClient();
  return useMutation(updatePoolAccountMutation(qc));
}

/** `PUT /account-pool/:provider/order`: waits for the server, whose view replaces the cache. */
export function reorderPoolMutation(qc: QueryClient) {
  return {
    mutationFn: ({ provider, accountIds }: { provider: PoolProvider; accountIds: string[] }) =>
      api.put(`/api/v1/account-pool/${provider}/order`, { body: { accountIds }, schema: AccountPoolView }),
    onSuccess: (view: AccountPoolView) => qc.setQueryData(poolKeys.view, view),
  };
}

export function useReorderPool() {
  const qc = useQueryClient();
  return useMutation(reorderPoolMutation(qc));
}

/** `PUT /account-pool/:provider/policy` (strategy, scope, fallback to the device's login). */
export function updatePoolPolicyMutation(qc: QueryClient) {
  return {
    mutationFn: ({ provider, body }: { provider: PoolProvider; body: UpdatePoolPolicyRequest }) =>
      api.put(`/api/v1/account-pool/${provider}/policy`, { body, schema: PoolPolicy }),
    onSuccess: (policy: PoolPolicy) => {
      const view = qc.getQueryData<AccountPoolView>(poolKeys.view);
      if (view)
        qc.setQueryData(poolKeys.view, { ...view, [policy.provider]: { ...view[policy.provider], policy } });
      // The members' previews name the strategy.
      void qc.invalidateQueries({ queryKey: poolKeys.previews });
    },
  };
}

export function useUpdatePoolPolicy() {
  const qc = useQueryClient();
  return useMutation(updatePoolPolicyMutation(qc));
}

/** `DELETE /account-pool/accounts/:id`: sessions on it move to the next account at their next turn (PD-25). */
export function removePoolAccountMutation(qc: QueryClient) {
  return {
    mutationFn: (id: string) => api.del(`/api/v1/account-pool/accounts/${id}`, { schema: Ok }),
    onSuccess: () => refreshPool(qc),
  };
}

export function useRemovePoolAccount() {
  const qc = useQueryClient();
  return useMutation(removePoolAccountMutation(qc));
}

// ---- ChatGPT sign-ins: for bots (in the bots runtime) or on a server device (D-02, D-10) ----

/** Poll every 2 s while a sign-in is starting or waiting for its code to be used; stop otherwise. */
export function signInRefetchInterval(
  state: DeviceSignInState | ProviderAuthState | undefined,
): number | false {
  return state === "starting" || state === "pending" ? 2_000 : false;
}

/** `GET /model-providers/openai-codex/auth` while this dialog's bots sign-in runs. */
export function useBotPoolSignIn(enabled: boolean) {
  return useQuery({
    enabled,
    queryKey: poolKeys.botSignIn,
    queryFn: ({ signal }) =>
      api.get("/api/v1/model-providers/openai-codex/auth", { schema: ProviderAuthStatus, signal }),
    retry: noRetryOn4xx,
    refetchInterval: (q) => signInRefetchInterval(q.state.data?.state),
  });
}

/**
 * Start a sign-in for bots that becomes a pool account once the bots runtime reports it connected (PD-12).
 * 07.13.1.1.1 (D-08): `accountId` signs that live account in again (Reconnect) instead of adding one.
 */
export function startBotPoolSignInMutation(qc: QueryClient) {
  return {
    mutationFn: ({ label, restart, accountId }: { label: string; restart?: boolean; accountId?: string }) =>
      api.post("/api/v1/model-providers/openai-codex/auth", {
        body: {
          poolAccount: { label, ...(accountId ? { accountId } : {}) },
          ...(restart ? { restart: true } : {}),
        },
        schema: ProviderAuthStatus,
      }),
    onSuccess: (status: ProviderAuthStatus) => qc.setQueryData(poolKeys.botSignIn, status),
  };
}

export function useStartBotPoolSignIn() {
  const qc = useQueryClient();
  return useMutation(startBotPoolSignInMutation(qc));
}

export function cancelBotPoolSignInMutation(qc: QueryClient) {
  return {
    mutationFn: () => api.del("/api/v1/model-providers/openai-codex/auth", { schema: ProviderAuthStatus }),
    onSuccess: (status: ProviderAuthStatus) => qc.setQueryData(poolKeys.botSignIn, status),
  };
}

export function useCancelBotPoolSignIn() {
  const qc = useQueryClient();
  return useMutation(cancelBotPoolSignInMutation(qc));
}

const deviceSignInPath = (deviceId: string) =>
  `/api/v1/account-pool/chatgpt/device-sign-ins/current?deviceId=${encodeURIComponent(deviceId)}`;

/** `GET /account-pool/chatgpt/device-sign-ins/current?deviceId=` while a device sign-in runs. */
export function useDeviceSignIn(deviceId: string | null, enabled: boolean) {
  return useQuery({
    enabled: enabled && !!deviceId,
    queryKey: poolKeys.deviceSignIn(deviceId ?? ""),
    queryFn: ({ signal }) =>
      api.get(deviceSignInPath(deviceId ?? ""), { schema: DeviceSignIn.nullable(), signal }),
    retry: noRetryOn4xx,
    refetchInterval: (q) => signInRefetchInterval(q.state.data?.state),
  });
}

/**
 * Sign a ChatGPT account in on a server device: Codex's device code runs there, in a new slot; with `accountId`, in
 * that account's own slot again (Reconnect, 07.13.1.1.1 D-08; the API refuses another device with `wrong_device`).
 */
export function startDeviceSignInMutation(qc: QueryClient) {
  return {
    mutationFn: (body: StartDeviceSignInRequest) =>
      api.post("/api/v1/account-pool/chatgpt/device-sign-ins", { body, schema: DeviceSignIn }),
    onSuccess: (signIn: DeviceSignIn) => qc.setQueryData(poolKeys.deviceSignIn(signIn.deviceId), signIn),
  };
}

export function useStartDeviceSignIn() {
  const qc = useQueryClient();
  return useMutation(startDeviceSignInMutation(qc));
}

export function cancelDeviceSignInMutation(qc: QueryClient) {
  return {
    mutationFn: (deviceId: string) =>
      api.del(deviceSignInPath(deviceId), { schema: DeviceSignIn.nullable() }),
    onSuccess: (signIn: DeviceSignIn | null, deviceId: string) =>
      qc.setQueryData(poolKeys.deviceSignIn(deviceId), signIn),
  };
}

export function useCancelDeviceSignIn() {
  const qc = useQueryClient();
  return useMutation(cancelDeviceSignInMutation(qc));
}

/** A sign-in connected: the new account is in the pool (and, for bots, the Models page's provider changed). */
export function onSignInConnected(qc: QueryClient) {
  void refreshPool(qc);
  void qc.invalidateQueries({ queryKey: botKeys.providers });
  void qc.invalidateQueries({ queryKey: botKeys.providerAuth("openai-codex") });
}

/** T-07.18-15-02: the one-time code and its link leave the page's cache when the dialog closes. */
export function forgetSignIn(qc: QueryClient, deviceId: string | null) {
  qc.removeQueries({ queryKey: poolKeys.botSignIn });
  if (deviceId) qc.removeQueries({ queryKey: poolKeys.deviceSignIn(deviceId) });
}
