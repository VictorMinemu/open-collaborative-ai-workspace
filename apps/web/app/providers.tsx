"use client";

import { INSTALLED_WORKSPACE_ORIGIN } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ThemeProvider } from "next-themes";
import { type ReactNode, useEffect, useState } from "react";
import { ChatOutboxDelivery } from "@/components/chat/chat-outbox-delivery";
import { AppearanceSync } from "@/components/shell/appearance-sync";
import { ConnectionNotice } from "@/components/shell/connection-notice";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { retryInstalledQuery } from "@/lib/api";
import { ConfigProvider, type RuntimeConfig } from "@/lib/config";
import { keepLoadedCache, recheckSessionOnUnauthorized } from "@/lib/queries";
import { RealtimeProvider } from "@/lib/realtime";

export function Providers({
  config,
  children,
  nonce,
}: {
  config: RuntimeConfig;
  children: ReactNode;
  nonce?: string;
}) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        queryCache: keepLoadedCache(),
        defaultOptions: {
          queries: {
            refetchOnWindowFocus: false,
            staleTime: 15_000,
            retryDelay: 600,
            ...(config.workspace ? { retry: retryInstalledQuery } : {}),
          },
          mutations: { retry: false },
        },
      }),
  );
  useEffect(() => recheckSessionOnUnauthorized(queryClient), [queryClient]);

  // next-themes emits a bootstrap for server-rendered pages. The installed
  // client mounts locally and applies the theme through the provider itself.
  const themeScript =
    config.apiUrl === INSTALLED_WORKSPACE_ORIGIN
      ? { id: "ocw-installed-theme", type: "text/plain" }
      : undefined;
  return (
    <ConfigProvider config={config}>
      <ThemeProvider
        nonce={nonce}
        scriptProps={themeScript}
        attribute="class"
        defaultTheme="system"
        enableSystem
        disableTransitionOnChange
      >
        <QueryClientProvider client={queryClient}>
          <AppearanceSync />
          <RealtimeProvider>
            <TooltipProvider delay={400}>{children}</TooltipProvider>
            <ChatOutboxDelivery />
            <ConnectionNotice />
          </RealtimeProvider>
          <Toaster />
        </QueryClientProvider>
      </ThemeProvider>
    </ConfigProvider>
  );
}
