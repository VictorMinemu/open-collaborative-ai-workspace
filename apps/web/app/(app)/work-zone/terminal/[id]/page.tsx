import type { Metadata } from "next";
import { Suspense } from "react";
import { TerminalPage } from "@/components/work-zone/terminal/terminal-page";

export const metadata: Metadata = { title: "Work Zone" };

export default async function WorkTerminalPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return (
    <Suspense>
      <TerminalPage id={id} />
    </Suspense>
  );
}
