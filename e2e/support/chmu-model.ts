import { type APIRequestContext, expect } from "@playwright/test";
import { ModelProviderList } from "../../packages/contracts/src/agent";
import { BotChatSettingsView } from "../../packages/contracts/src/bot-chat";
import { FAKE_URL } from "./bot-tools";
import { configureAnthropic, HAIKU } from "./scheduled";

// The one-model mock workspace intentionally has no model chip. Register a second
// choice using only the synthetic provider on the isolated stack.
export async function alternativeModel(admin: APIRequestContext) {
  if (!/^http:\/\/127\.0\.0\.1:69\d\d$/u.test(FAKE_URL)) throw new Error("Expected the private fake model.");
  const path = "/api/v1/model-providers";
  const state = async () => {
    const response = await admin.get(path);
    expect(response.ok()).toBe(true);
    const list = ModelProviderList.parse(await response.json());
    if (!list.mockEnabled) throw new Error("Expected the mock-only workspace.");
    return list.providers.find((p) => p.provider === HAIKU.provider);
  };
  const before = await state();
  if (before && before.baseUrl !== FAKE_URL) throw new Error("The isolated test provider is unavailable.");
  if (before) {
    const changed = await admin.post(path, {
      data: {
        provider: before.provider,
        baseUrl: FAKE_URL,
        enabled: true,
        allowedModels: [HAIKU.modelId],
      },
    });
    expect(changed.ok()).toBe(true);
  } else await configureAnthropic(admin, [HAIKU.modelId]);
  return async () => {
    const restored = before
      ? await admin.post(path, {
          data: {
            provider: before.provider,
            baseUrl: before.baseUrl,
            enabled: before.enabled,
            allowedModels: before.allowedModels,
          },
        })
      : await admin.delete(path + "/" + HAIKU.provider);
    expect(restored.ok()).toBe(true);
    const after = await state();
    expect(after?.allowedModels).toEqual(before?.allowedModels);
    expect(after?.enabled).toBe(before?.enabled);
    expect(after?.baseUrl === before?.baseUrl).toBe(true);
  };
}
export async function currentModel(api: APIRequestContext, conversationId: string) {
  const r = await api.get("/api/v1/conversations/" + conversationId + "/bot-settings");
  expect(r.ok()).toBe(true);
  return BotChatSettingsView.parse(await r.json());
}
