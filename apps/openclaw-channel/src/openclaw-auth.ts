import type { CellAuthProfileReport, SubscriptionProviderId } from "./agent-channel-protocol.js";
import type { EventStreamLogger } from "./event-stream.js";
import { isUsableCredential, storedExpiresAt } from "./oauth-health.js";
import type { PluginRuntimeLike } from "./openclaw-port.js";
import type { SubscriptionAccount, SubscriptionAuthDriver, SubscriptionSignIn } from "./subscription-auth.js";

/**
 * Subscription sign-in backed by OpenClaw itself (ADR-0006). OpenClaw 2026.9.7 implements ChatGPT/Codex
 * device-code login in its bundled `openai` provider plugin (auth method `device-code`: auth.openai.com
 * user code → poll → token exchange) and stores the resulting OAuth profile (`openai:<email>`) in its
 * auth store, refreshing it on use. We drive the very same flow its channel `/login` command and Control
 * UI use (`runModelsAuthLoginFlow`), with a prompter that hands the code to the OCW web UI instead of a
 * terminal. Verified on a real 2026.9.7 gateway (code issued by auth.openai.com).
 *
 * 07.18 (D-02, PD-12): several ChatGPT accounts live side by side in the same store, each under its own profile id
 * (`openai:pool-<accountId>`, asked through the flow's `profileId`, probe A-03 in openclaw-sdk.d.ts); `profiles` lists
 * every one of them and `logout` can remove only some.
 */

const TARGET: Record<SubscriptionProviderId, { provider: string; method: string; ownerPluginId: string }> = {
  "openai-codex": { provider: "openai", method: "device-code", ownerPluginId: "openai" },
};

/**
 * Agent whose auth store receives the credential. `main` is OpenClaw's shared-main agent: its sign-ins go
 * to the shared store that every `ocw-*` bot agent reads through (no per-bot copies of refresh tokens).
 */
export const AUTH_AGENT_ID = "main";

const LOGIN_FLOW_MODULE = "openclaw/plugin-sdk/provider-auth-login-flow-runtime";
const PROVIDER_AUTH_MODULE = "openclaw/plugin-sdk/provider-auth";

type StoredCredential = Record<string, unknown> & {
  type?: string;
  provider?: string;
  email?: string;
  chatgptPlanType?: string;
  access?: string;
  refresh?: string;
};

/** `openai:owner@example.com` → `owner@example.com`. */
export function emailFromProfileId(profileId: string): string | null {
  const rest = profileId.slice(profileId.indexOf(":") + 1);
  return rest.includes("@") ? rest : null;
}

/**
 * 07.13.1.1.1 (D-08, review HI-04): a credential OpenClaw left FAILED-fenced (its `access` / `refresh` replaced by the
 * inert `openclaw-oauth-refresh-fence:v1:…:failed:` marker) is not a sign-in; a PENDING fence is a refresh in flight and
 * still one (`isUsableCredential`).
 */
function isUsable(cred: StoredCredential): boolean {
  return isUsableCredential(cred);
}

function accountOf(id: string, cred: StoredCredential): SubscriptionAccount {
  return {
    email: typeof cred.email === "string" && cred.email ? cred.email : emailFromProfileId(id),
    planType: typeof cred.chatgptPlanType === "string" ? cred.chatgptPlanType : null,
  };
}

/**
 * 07.18 (PD-12): every OAuth profile of `provider` in an auth store snapshot, in store order, with whether it can be
 * used (a refresh or an access token is present and it is not a refresh fence) and (07.13.1.1.1, D-06) OpenClaw's
 * stored expiry of its access token. Identity only, never a token (pure; unit-tested).
 */
export function profilesFromStore(
  store: { profiles?: Record<string, StoredCredential> } | undefined,
  provider: string,
): CellAuthProfileReport[] {
  const out: CellAuthProfileReport[] = [];
  for (const [id, cred] of Object.entries(store?.profiles ?? {})) {
    if (cred?.provider !== provider || cred.type !== "oauth") continue;
    out.push({
      profileId: id,
      ...accountOf(id, cred),
      usable: isUsable(cred),
      expiresAt: storedExpiresAt(cred),
    });
  }
  return out;
}

/** First usable OAuth credential of `provider` in an auth store snapshot (pure; unit-tested). */
export function accountFromStore(
  store: { profiles?: Record<string, StoredCredential> } | undefined,
  provider: string,
): SubscriptionAccount | null {
  for (const [id, cred] of Object.entries(store?.profiles ?? {})) {
    if (cred?.provider !== provider || cred.type !== "oauth") continue;
    if (!isUsable(cred)) continue;
    return accountOf(id, cred);
  }
  return null;
}

/** ADR-0187: the ChatGPT sign-ins OpenClaw holds, for a read-only question to the plan. In memory only. */
export function storedChatgptCredentials(
  runtime: PluginRuntimeLike,
): Record<string, Record<string, unknown>> {
  const store = runtime.modelAuth?.ensureAuthProfileStore(undefined, {
    readOnly: true,
    allowKeychainPrompt: false,
  }) as { profiles?: Record<string, StoredCredential> } | undefined;
  const { provider } = TARGET["openai-codex"];
  return Object.fromEntries(
    Object.entries(store?.profiles ?? {}).filter(([, c]) => c?.provider === provider && c.type === "oauth"),
  );
}

export function createOpenClawAuthDriver(opts: {
  runtime: PluginRuntimeLike;
  log?: EventStreamLogger;
  /** Test seam: module loader (defaults to dynamic import of the OpenClaw SDK subpaths). */
  load?: (specifier: string) => Promise<unknown>;
}): SubscriptionAuthDriver {
  const { runtime } = opts;
  // Literal specifiers: OpenClaw's plugin loader only aliases `openclaw/plugin-sdk/*` it can see statically.
  const load =
    opts.load ??
    ((specifier: string) =>
      specifier === LOGIN_FLOW_MODULE
        ? import("openclaw/plugin-sdk/provider-auth-login-flow-runtime")
        : import("openclaw/plugin-sdk/provider-auth"));
  const loginFlow = () =>
    load(LOGIN_FLOW_MODULE) as Promise<typeof import("openclaw/plugin-sdk/provider-auth-login-flow-runtime")>;

  function readStore() {
    if (!runtime.modelAuth) throw new Error("OpenClaw runtime has no modelAuth (needs >= 2026.9.7)");
    return runtime.modelAuth.ensureAuthProfileStore(undefined, {
      readOnly: true,
      allowKeychainPrompt: false,
    });
  }

  async function refreshGateway(): Promise<void> {
    const flow = await loginFlow();
    await flow.refreshProviderLoginAuthState({
      agentId: AUTH_AGENT_ID,
      readConfig: () => runtime.config.current(),
      assertCurrent: () => {},
    });
  }

  const driver: SubscriptionAuthDriver = {
    async login({ provider, profileId, signal, onDeviceCode }): Promise<SubscriptionSignIn> {
      const target = TARGET[provider];
      const flow = await loginFlow();
      let verificationUrl: string | null = null;
      const quiet = async () => {};
      const unsupported = async (): Promise<never> => {
        throw new Error("interactive prompts are not available in the Tandem cell");
      };
      const result = await flow.runModelsAuthLoginFlow({
        provider: target.provider,
        method: target.method,
        ownerPluginId: target.ownerPluginId,
        credentialOnly: true,
        // 07.18 (A-03): the flow stores its one returned profile under this id; absent = today's id (`openai:<email>`).
        ...(profileId ? { profileId } : {}),
        agent: AUTH_AGENT_ID,
        config: runtime.config.current(),
        // OpenClaw's own progress/notes would echo the URL; the code goes ONLY through onDeviceCode.
        runtime: {
          log: () => {},
          error: () => {},
          exit: (code: number): never => {
            throw new Error(`sign-in exited with status ${code}`);
          },
        },
        prompter: {
          intro: quiet,
          outro: quiet,
          note: quiet,
          plain: quiet,
          async deviceCode({ code, expiresInMinutes }) {
            signal.throwIfAborted();
            if (!verificationUrl) throw new Error("OpenClaw issued a device code without a verification URL");
            await onDeviceCode({ verificationUrl, userCode: code, expiresInMs: expiresInMinutes * 60_000 });
          },
          // Only reachable for the post-save model-access question; OCW pins each bot's model itself.
          select: async (p) => p.options.find((o) => o.value === "keep")?.value ?? unsupported(),
          multiselect: unsupported,
          text: unsupported,
          confirm: async () => false,
          progress: () => ({ update: () => {}, stop: () => {} }),
        },
        signal,
        // Remote: the code is shown elsewhere (the OCW web UI); OpenClaw hands us the URL first.
        isRemote: true,
        openUrl: async (url) => {
          verificationUrl = url;
        },
        assertCurrent: () => signal.throwIfAborted(),
        beforePersistentEffect: () => signal.throwIfAborted(),
        onModelAccessRequested: () => {},
        refreshAfterLogin: (agentId) =>
          flow.refreshProviderLoginAuthState({
            agentId,
            readConfig: () => runtime.config.current(),
            assertCurrent: () => {},
          }),
      });
      const profile = result.profiles.find((p) => p.mode === "oauth") ?? result.profiles[0];
      if (!profile) throw new Error("the sign-in returned no credential");
      if (result.authRefresh !== "refreshed") {
        opts.log?.warn?.(`sign-in saved but the gateway refresh reported ${result.authRefresh}`);
      }
      // The account this flow signed in (several may be stored now), else the first usable one as before.
      const store = readStore() as { profiles?: Record<string, StoredCredential> } | undefined;
      const cred = store?.profiles?.[profile.profileId];
      const account = cred
        ? accountOf(profile.profileId, cred)
        : (accountFromStore(store, target.provider) ?? {
            email: emailFromProfileId(profile.profileId),
            planType: null,
          });
      return { ...account, profileId: profile.profileId };
    },

    async status(provider) {
      return accountFromStore(readStore() as never, TARGET[provider].provider);
    },

    async profiles(provider) {
      return profilesFromStore(readStore() as never, TARGET[provider].provider);
    },

    async logout(provider, profileIds) {
      const target = TARGET[provider];
      // 07.18 (E15): only this provider's ids. OpenClaw removes exact ids whatever their provider, so an id of
      // another provider never goes through here, and an empty filter never widens to "every profile".
      const only = profileIds?.filter((id) => id.startsWith(`${target.provider}:`));
      if (only?.length === 0) return;
      const auth = (await load(PROVIDER_AUTH_MODULE)) as typeof import("openclaw/plugin-sdk/provider-auth");
      await auth.removeProviderAuthProfilesWithLock({
        cfg: runtime.config.current(),
        provider: target.provider,
        ...(only ? { profileIds: only } : {}),
      });
      await refreshGateway().catch((error: unknown) => {
        opts.log?.warn?.(
          `auth refresh after sign-out failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
      const left = only
        ? profilesFromStore(readStore() as never, target.provider).some((p) => only.includes(p.profileId))
        : accountFromStore(readStore() as never, target.provider) !== null;
      if (left) throw new Error("the auth store is busy; the credential is still present");
    },
  };
  return driver;
}
