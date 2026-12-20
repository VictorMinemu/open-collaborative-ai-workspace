import { Suspense } from "react";
import { MessagingInboxPage } from "@/components/messaging/inbox";
export const metadata = { title: "Messaging" };
export default function MessagingPage() {
  return (
    <Suspense>
      <MessagingInboxPage />
    </Suspense>
  );
}
