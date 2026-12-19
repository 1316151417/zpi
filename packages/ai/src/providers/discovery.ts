import type { Model } from "../types.ts";
import { isJsonObject } from "../utils/transcript.ts";
import { modelDefaults, modelProtocolDefaults, providerBaseUrl } from "./registry.ts";

type ChatGPTModel = Pick<
  Model,
  "id" | "reasoning" | "contextWindow" | "maxTokens" | "compat" | "reasoningConfig" | "serviceTiers"
> & { input: ("text" | "image" | "video" | "pdf")[] };

function accountModel(item: unknown): ChatGPTModel | undefined {
  if (!isJsonObject(item) || item.visibility !== "list") return;
  const id = item.slug ?? item.id;
  if (typeof id !== "string" || !id.trim() || id.length > 200) return;
  const model: ChatGPTModel = {
    id: id.trim(),
    ...modelDefaults,
    ...modelProtocolDefaults("openai-responses"),
    input: ["text"],
  };
  const modalities = item.input_modalities ?? item.input;
  for (const type of ["image", "video", "pdf"] as const) {
    if (
      (type === "image" && item.supports_image_inputs === true) ||
      (Array.isArray(modalities) && modalities.includes(type))
    )
      model.input.push(type);
  }
  if (typeof item.support_verbosity === "boolean")
    model.compat = { ...model.compat, supportsVerbosity: item.support_verbosity };
  const tiers = item.service_tiers ?? item.additional_speed_tiers;
  if (Array.isArray(tiers))
    model.serviceTiers = [
      ...new Set(
        tiers.flatMap((value) => {
          const tier = typeof value === "string" ? value : isJsonObject(value) ? value.id : undefined;
          return typeof tier === "string" && tier.trim() && tier.length <= 128
            ? [tier === "fast" ? "priority" : tier]
            : [];
        }),
      ),
    ];
  return model;
}

export async function fetchChatGPTModels(
  accessToken: string,
  fetcher: typeof fetch = fetch,
): Promise<ChatGPTModel[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetcher(new URL(`${providerBaseUrl("openai-chatgpt")}/models`), {
      headers: { Accept: "application/json", Authorization: `Bearer ${accessToken}` },
      signal: controller.signal,
      cache: "no-store",
      redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`HTTP ${response.status}`);
    }
    const reader = response.body?.getReader();
    if (!reader) throw new Error("空响应");
    const decoder = new TextDecoder();
    let text = "";
    let size = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > 2 * 1024 * 1024) {
          await reader.cancel();
          throw new Error("模型目录过大");
        }
        text += decoder.decode(value, { stream: true });
      }
    } finally {
      reader.releaseLock();
    }
    const data: unknown = JSON.parse(text + decoder.decode());
    const container = isJsonObject(data) ? (data.models ?? data.data) : data;
    const entries = isJsonObject(container) ? container.models : container;
    const models = new Map<string, ChatGPTModel>();
    if (Array.isArray(entries)) {
      for (const entry of entries.slice(0, 500)) {
        const model = accountModel(entry);
        if (model) models.set(model.id, model);
      }
    }
    if (!models.size) throw new Error("未返回可用模型");
    return [...models.values()];
  } catch {
    throw new Error("provider: 无法获取 ChatGPT 模型列表，请检查登录状态和网络");
  } finally {
    clearTimeout(timer);
  }
}
