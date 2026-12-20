import type { PluginRuntimeLike } from "../openclaw-port.js";

/** A channel runtime with a FIFO of admissions, with the exact arguments captured for assertions. */
export function createFakeRuntime({
  dispatchResults = [],
  fireAgentRunStart = false,
}: {
  dispatchResults?: unknown[];
  fireAgentRunStart?: boolean;
} = {}) {
  const dispatches: Record<string, unknown>[] = [];
  const runtime: PluginRuntimeLike = {
    config: {
      current: () => ({}),
      async mutateConfigFile({ mutate }) {
        mutate({});
      },
    },
    channel: {
      routing: { buildAgentSessionKey: ({ agentId, peer }) => `agent:${agentId}:ocw:direct:${peer?.id}` },
      inbound: {
        ingress: {
          async resolveStable() {
            return { ingress: { admission: "dispatch" } };
          },
        },
        buildContext(params) {
          return params;
        },
        async dispatch(params) {
          dispatches.push(params);
          const options = params.replyOptions as { onAgentRunStart?: () => void } | undefined;
          if (fireAgentRunStart) options?.onAgentRunStart?.();
          return dispatchResults[dispatches.length - 1] ?? {};
        },
      },
    },
  };
  return { runtime, dispatches };
}
