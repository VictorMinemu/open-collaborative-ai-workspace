import { MessageSquareLock } from "lucide-react";
import { MessagingSettings } from "@/components/messaging/settings";
import { PageHeader } from "@/components/shell/page-header";
export const metadata = { title: "Messaging" };
export default function SettingsMessagingPage() {
  return (
    <>
      <PageHeader
        title="Messaging"
        className="[&_h1]:text-xl"
        icon={<MessageSquareLock />}
        description="Connected accounts and public replies"
      />
      <MessagingSettings />
    </>
  );
}
