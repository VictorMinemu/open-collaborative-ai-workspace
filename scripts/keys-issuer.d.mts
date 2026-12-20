import type { Browser, Page } from "@playwright/test";

export function openPrivateClient(browser: Browser): Promise<{
  link(page: Page): Promise<void>;
  restart(): Promise<void>;
  issue(): Promise<{
    refused(): Promise<boolean>;
    revoke(): Promise<void>;
    checkMember(memberId: string, conversationId: string): Promise<void>;
  }>;
}>;
