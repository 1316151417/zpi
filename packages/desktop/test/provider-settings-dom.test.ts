import { defaultPluginSettings } from "@zpi-dev/builtin-plugins";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { SettingsPage } from "../src/renderer/SettingsPage.tsx";
import { useStore } from "../src/renderer/store.ts";
import type { DesktopBridge, PublicSettings } from "../src/shared/bridge.ts";
import { defaultPreferences } from "../src/shared/config.ts";
import { defaultShortcuts } from "../src/shared/shortcuts.ts";

let root: Root;
let container: HTMLDivElement;
let settings: PublicSettings;
const fetchChatGPTModels = vi.fn<DesktopBridge["fetchChatGPTModels"]>();
const saveProvider = vi.fn<DesktopBridge["saveProvider"]>();
const query = <T extends Element>(selector: string): T => {
  const element = container.querySelector<T>(selector);
  expect(element, selector).not.toBeNull();
  return element as T;
};
const button = (text: string) => {
  const element = [...container.querySelectorAll("button")].find((item) => item.textContent === text);
  expect(element, text).toBeDefined();
  return element as HTMLButtonElement;
};
const click = async (element: HTMLElement) => {
  await act(async () => element.click());
};

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  settings = {
    autoArchive: { enabled: false, olderThanDays: 30 },
    providers: [],
    lastSelection: null,

    interface: defaultPreferences,
    shortcuts: defaultShortcuts("darwin"),
    plugins: structuredClone(defaultPluginSettings),
    credentialsPersisted: false,
    disabledSkillPaths: [],
  };
  fetchChatGPTModels.mockReset();
  saveProvider.mockReset().mockImplementation(async ({ apiKey: _, ...provider }) => {
    settings = { ...settings, providers: [{ ...provider, id: "openai", hasApiKey: true }] };
    return { ok: true, value: settings };
  });
  useStore.setState({ settings, sessions: new Map(), selected: undefined });
  Object.defineProperty(window, "zpi", {
    configurable: true,
    value: {
      platform: "darwin",
      fetchChatGPTModels,
      saveProvider,
      getProviderCredentials: async () => ({ ok: true, value: { apiKey: "fake-api-key" } }),
      getSettings: async () => ({ ok: true, value: settings }),
      listProjects: async () => ({ ok: true, value: [] }),
      listRecentSessions: async () => ({ ok: true, value: [] }),
    },
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(createElement(SettingsPage, { onClose: vi.fn() })));
  await click(query('button[aria-label="模型"]'));
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

test("adds OpenAI API with only a key and no models", async () => {
  expect(button("OpenAI（ChatGPT）")).toBeDefined();
  await click(button("OpenAI（API）"));
  expect(container.querySelector('input[aria-label="Base URL"]')).toBeNull();
  expect(container.querySelector('input[aria-label="提供商名称"]')).toBeNull();
  expect(query<HTMLButtonElement>('[aria-label="API 格式"]').disabled).toBe(true);
  expect(query('[aria-label="API 格式"]').textContent).toContain("OpenAI Responses");
  expect(container.querySelectorAll(".provider-connection-fields input")).toHaveLength(1);
  expect(container.querySelectorAll("[data-model-id]")).toHaveLength(0);
  expect(button("保存提供商").disabled).toBe(true);
  await act(async () => {
    const key = query<HTMLInputElement>("#model-provider-api-key");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(key, "fake-api-key");
    key.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click(button("保存提供商"));
  expect(fetchChatGPTModels).not.toHaveBeenCalled();
  expect(saveProvider).toHaveBeenCalledOnce();
  expect(saveProvider.mock.calls[0][0]).toMatchObject({
    preset: "openai-api",
    name: "OpenAI（API）",
    baseUrl: "https://api.openai.com/v1",
    api: "openai-responses",
    apiKey: "fake-api-key",
  });
  expect(settings.providers[0].models).toEqual([]);
  expect(container.querySelector('button[aria-label="获取模型"]')).toBeNull();
});
