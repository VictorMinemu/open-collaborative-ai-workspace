import type { Metadata } from "next";
import { IncognitoChat } from "@/components/ai-chat/incognito-chat";

export const metadata: Metadata = { title: "Incognito", robots: { index: false, follow: false } };
export default function IncognitoPage() {
  return <IncognitoChat />;
}
