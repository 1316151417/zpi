import type { ModelCompat, ProviderApi, ReasoningConfig } from "../types.ts";

export const providerPresets = [
  {
    id: "openai-chatgpt",
    name: "OpenAI（ChatGPT）",
    family: "openai",
    baseUrl: "https://api.openai.com/v1",
    envKeys: [],
  },
  {
    id: "openai-api",
    name: "OpenAI（API）",
    family: "openai",
    baseUrl: "https://api.openai.com/v1",
    envKeys: ["OPENAI_API_KEY"],
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    family: "deepseek",
    baseUrl: "https://api.deepseek.com",
    envKeys: ["DEEPSEEK_API_KEY"],
  },
  {
    id: "zhipu-coding",
    name: "智谱（Coding Plan）",
    family: "zhipu",
    baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
    envKeys: ["ZHIPU_API_KEY", "ZHIPU_CODING_API_KEY", "ZAI_CODING_CN_API_KEY"],
  },
  {
    id: "zhipu-api",
    name: "智谱（API）",
    family: "zhipu",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    envKeys: ["ZHIPU_PAYGO_API_KEY", "ZHIPU_STANDARD_API_KEY"],
  },
  {
    id: "minimax-coding",
    name: "MiniMax（Coding Plan）",
    family: "minimax",
    baseUrl: "https://api.minimax.cn/v1",
    envKeys: ["MINIMAX_API_KEY"],
  },
  {
    id: "minimax-api",
    name: "MiniMax（API）",
    family: "minimax",
    baseUrl: "https://api.minimax.cn/v1",
    envKeys: ["MINIMAX_PAYGO_API_KEY"],
  },
  {
    id: "mimo-coding",
    name: "MiMo（Token Plan）",
    family: "mimo",
    baseUrl: "https://token-plan-cn.xiaomimimo.com/v1",
    envKeys: ["MIMO_API_KEY", "XIAOMI_TOKEN_PLAN_CN_API_KEY"],
  },
  {
    id: "mimo-api",
    name: "MiMo（API）",
    family: "mimo",
    baseUrl: "https://api.xiaomimimo.com/v1",
    envKeys: ["MIMO_PAYGO_API_KEY", "XIAOMI_API_KEY"],
  },
] as const;
export type ProviderPresetId = (typeof providerPresets)[number]["id"];
export function getProviderPreset(id: string) {
  return providerPresets.find((preset) => preset.id === id);
}
export function usesChatGPTAuth(preset?: string): boolean {
  return preset === "openai-chatgpt";
}
const anthropicBaseUrls: Record<string, string> = {
  deepseek: "https://api.deepseek.com/anthropic",
  "zhipu-coding": "https://open.bigmodel.cn/api/anthropic",
  "zhipu-api": "https://open.bigmodel.cn/api/anthropic",
  "minimax-coding": "https://api.minimax.cn/anthropic",
  "minimax-api": "https://api.minimax.cn/anthropic",
  "mimo-coding": "https://token-plan-cn.xiaomimimo.com/anthropic",
  "mimo-api": "https://api.xiaomimimo.com/anthropic",
};
export function providerApis(preset?: string): readonly ProviderApi[] {
  return usesChatGPTAuth(preset) || preset === "openai-api"
    ? ["openai-responses"]
    : preset
      ? ["anthropic-messages", "openai-completions"]
      : ["anthropic-messages", "openai-completions", "openai-responses"];
}
export function providerApi(preset?: string, api?: ProviderApi): ProviderApi {
  return usesChatGPTAuth(preset) || preset === "openai-api"
    ? "openai-responses"
    : (api ?? "anthropic-messages");
}
export function providerBaseUrl(preset: string, api = providerApi(preset)): string {
  const descriptor = getProviderPreset(preset);
  if (!descriptor || !providerApis(preset).includes(api)) throw new Error("configuration: 不支持的预置协议");
  return api === "anthropic-messages" ? anthropicBaseUrls[preset] : descriptor.baseUrl;
}

export const modelDefaults = {
  contextWindow: 500000,
  maxTokens: 128000,
  reasoning: true,
  defaultThinkingLevel: "medium",
} as const;

export function modelProtocolDefaults(
  api: ProviderApi,
  preset?: string,
): { compat: ModelCompat; reasoningConfig: ReasoningConfig; samplingParams?: Record<string, unknown> } {
  const levels = ["low", "medium", "high", "xhigh", "max"];
  const disabled = 'reasoningLevel == "none" ? {"thinking": {"type": "disabled"}} : ';
  if (api === "anthropic-messages")
    return {
      compat: {
        forceAdaptiveThinking: true,
        ...(preset
          ? {
              supportsEagerToolInputStreaming: false,
              supportsLongCacheRetention: false,
              allowEmptySignature: true,
            }
          : {}),
      },
      reasoningConfig: {
        levels,
        map: `${disabled}{"thinking": {"type": "adaptive"}, "output_config": {"effort": reasoningLevel}}`,
      },
    };
  const compat: ModelCompat = { supportsReasoningEffort: true };
  const family = preset && getProviderPreset(preset)?.family;
  if (api === "openai-completions" && family && family !== "openai") {
    const thinking =
      family === "zhipu"
        ? { type: "enabled", clear_thinking: false }
        : { type: family === "minimax" ? "adaptive" : "enabled" };
    if (family === "deepseek" || family === "zhipu") compat.maxTokensField = "max_tokens";
    if (family === "deepseek" || family === "mimo") compat.requiresReasoningContentOnAssistantMessages = true;
    return {
      compat,
      reasoningConfig: {
        levels,
        map: `${disabled}{"thinking": ${JSON.stringify(thinking)}, "reasoning_effort": reasoningLevel}`,
      },
      ...(family === "minimax" ? { samplingParams: { reasoning_split: true } } : {}),
    };
  }
  return { compat, reasoningConfig: { levels, map: '{"reasoning_effort": reasoningLevel}' } };
}

export function discoverProviderCredentials(env: Record<string, string | undefined>) {
  return providerPresets.flatMap((preset) => {
    const envKey = preset.envKeys.find(
      (key) =>
        env[key]?.trim() &&
        !Array.from(env[key] ?? "").some(
          (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
        ),
    );
    return envKey ? [{ preset: preset.id, envKey, apiKey: env[envKey] as string }] : [];
  });
}
