import { PRODUCT_NAME } from "@ocw/contracts";
import type { Metadata, Viewport } from "next";
import { headers } from "next/headers";
import { connection } from "next/server";
import type { ReactNode } from "react";
import { APPEARANCE_BOOT } from "@/lib/appearance-boot";
import { toRuntimeConfig } from "@/lib/runtime-config";
import { Providers } from "./providers";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: PRODUCT_NAME, template: `%s · ${PRODUCT_NAME}` },
  description: `${PRODUCT_NAME}: where people and AI agents work together.`,
};

export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#ffffff" },
    { media: "(prefers-color-scheme: dark)", color: "#0f0f12" },
  ],
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  // Read the API URL per request (not inlined at build time) so one image serves any deployment.
  await connection();
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  const config = toRuntimeConfig(process.env.OCW_PUBLIC_API_URL ?? "http://localhost:4000");

  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        {/* ADR-0163: the look this browser painted last, before the first frame. A constant, with the page's nonce. */}
        <script
          nonce={nonce}
          suppressHydrationWarning
          // biome-ignore lint/security/noDangerouslySetInnerHtml: a constant script of ours, never data
          dangerouslySetInnerHTML={{ __html: APPEARANCE_BOOT }}
        />
      </head>
      <body className="min-h-dvh font-sans">
        <Providers config={config} nonce={nonce}>
          {children}
        </Providers>
      </body>
    </html>
  );
}
