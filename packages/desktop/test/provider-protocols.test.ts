import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  modelProtocolDefaults,
  providerApi,
  providerApis,
  providerBaseUrl,
  providerPresets,
} from "@zpi-dev/ai";
import { expect, it } from "vitest";
import { SettingsStore } from "../src/main/storage.ts";
import { draftModel, serializeModel } from "../src/renderer/ModelConfigDialog.tsx";
import { availablePresets } from "../src/shared/config.ts";

const codec = {
  isEncryptionAvailable: () => true,
  encryptString: (value: string) => Buffer.from(value),
  decryptString: (value: Buffer) => value.toString(),
};

it("persists each preset's supported connections without losing its credentials or models", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-protocols-"));
  try {
    let settings = new SettingsStore(dir, codec);
    for (const preset of providerPresets.filter((preset) => preset.id !== "openai-chatgpt")) {
      expect(providerApi(preset.id)).toBe(
        preset.id === "openai-api" ? "openai-responses" : "anthropic-messages",
      );
      for (const api of providerApis(preset.id)) {
        settings.saveProvider({
          id: preset.id,
          preset: preset.id,
          name: preset.name,
          api,
          baseUrl: providerBaseUrl(preset.id, api),
          apiKey: "test-secret",
          models: [serializeModel(draftModel({ id: "manual", ...modelProtocolDefaults(api, preset.id) }))],
        });
        settings = new SettingsStore(dir, codec);
        const saved = settings.snapshot(preset.id);
        expect(saved.api).toBe(api);
        expect(saved.apiKey).toBe("test-secret");
        const model = settings.getModel({ provider: preset.id, modelId: saved.models[0].id });
        expect(model?.api).toBe(api);
        expect(model?.baseUrl).toBe(providerBaseUrl(preset.id, api));
        expect(model).toBeDefined();
        expect(model?.auth).toBeUndefined();
        if (model) expect(availablePresets(model)).toEqual(["low", "medium", "high", "xhigh", "max"]);
      }
    }
    expect(() =>
      settings.saveProvider({ ...settings.snapshot("mimo-api"), api: "openai-responses" }),
    ).toThrow("不支持的 API 格式");
    expect(() =>
      settings.saveProvider({ ...settings.snapshot("mimo-api"), api: "anthropic-messages" }),
    ).toThrow("地址不匹配");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("uses Responses without prepopulating models for OpenAI API keys", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-openai-api-"));
  const settings = new SettingsStore(dir, codec);
  try {
    expect(providerApis("openai-api")).toEqual(["openai-responses"]);
    settings.saveProvider({
      id: "openai-api",
      name: "OpenAI",
      preset: "openai-api",
      api: providerApi("openai-api"),
      apiKey: "fake-api-key",
      baseUrl: providerBaseUrl("openai-api"),
      models: [],
    });
    expect(settings.snapshot("openai-api")).toMatchObject({
      preset: "openai-api",
      api: "openai-responses",
      apiKey: "fake-api-key",
      baseUrl: "https://api.openai.com/v1",
      models: [],
    });
    expect(() =>
      settings.saveProvider({ ...settings.snapshot("openai-api"), api: "openai-completions" }),
    ).toThrow("不支持的 API 格式");
  } finally {
    settings.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("keeps existing protocol-less records on Chat Completions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zpi-legacy-protocol-"));
  try {
    let settings = new SettingsStore(dir, codec);
    settings.saveProvider({
      id: "legacy",
      preset: "deepseek",
      name: "Legacy",
      baseUrl: "https://api.deepseek.com",
      apiKey: "test-secret",
      models: [{ id: "deepseek-flash", reasoning: false }],
    });
    settings = new SettingsStore(dir, codec);
    expect(settings.getModel({ provider: "legacy", modelId: "deepseek-flash" })?.api).toBe(
      "openai-completions",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
