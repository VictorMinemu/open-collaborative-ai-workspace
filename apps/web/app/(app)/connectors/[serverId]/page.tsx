import type { Metadata } from "next";
import { Suspense } from "react";
import { ConnectorPage } from "@/components/connectors/connector-page";

export const metadata: Metadata = { title: "Connector" };

export default async function Page({ params }: { params: Promise<{ serverId: string }> }) {
  const { serverId } = await params;
  return (
    <Suspense>
      <ConnectorPage id={serverId} />
    </Suspense>
  );
}
