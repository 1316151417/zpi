import { homedir } from "node:os";
import { resolve } from "node:path";
import {
  discoverProviderCredentials,
  type Model,
  modelDefaults,
  modelProtocolDefaults,
  providerApi,
  providerBaseUrl,
} from "@zpi-dev/ai";
import { ModelRuntime } from "@zpi-dev/coding-agent";
import type { Options } from "./types.ts";

export async function runtimeFor(options: Options): Promise<ModelRuntime> {
  if (options.zpi?.modelRuntime) return options.zpi.modelRuntime;
  const runtime = await ModelRuntime.create({ fetch: options.zpi?.fetch });
  const env = options.env ?? process.env;
  const name = options.model;
  const providers = Object.entries(options.zpi?.providers ?? {});
  // Never bind a bare model from an explicit configuration to unrelated environment credentials.
  const useEnvironment = !providers.length || Boolean(name?.includes("/"));
  for (const { preset, apiKey } of discoverProviderCredentials(env)) {
    if (!useEnvironment || !name || (name.includes("/") && !name.startsWith(`${preset}/`))) continue;
    const id = name.startsWith(`${preset}/`) ? name.slice(preset.length + 1) : name;
    if (!id) continue;
    const api = providerApi(preset);
    runtime.registerProvider(preset, {
      apiKey,
      api,
      baseUrl: providerBaseUrl(preset, api),
      models: [
        {
          id,
          name: id,
          input: ["text"],
          ...modelDefaults,
          ...modelProtocolDefaults(api, preset),
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        },
      ],
    });
  }
  if (useEnvironment && env.ANTHROPIC_API_KEY && (!name?.includes("/") || name.startsWith("anthropic/"))) {
    const id = (options.model ?? env.ANTHROPIC_MODEL)?.replace(/^anthropic\//, "");
    if (!id) throw new Error("Set options.model or ANTHROPIC_MODEL for the Anthropic provider");
    runtime.registerProvider("anthropic", {
      apiKey: env.ANTHROPIC_API_KEY,
      api: "anthropic-messages",
      baseUrl: env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com",
      models: [
        {
          id,
          name: id,
          input: ["text", "image"],
          reasoning: true,
          contextWindow: 200000,
          maxTokens: 32000,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        },
      ],
    });
  }
  for (const [id, config] of providers) runtime.registerProvider(id, config);
  return runtime;
}
export async function selectModel(runtime: ModelRuntime, name?: string): Promise<Model> {
  const models = await runtime.getAvailable();
  const qualified = name ? models.filter((model) => `${model.provider}/${model.id}` === name) : [];
  const provider = name ? models.filter((model) => model.provider === name) : [];
  const matches = qualified.length
    ? qualified
    : provider.length
      ? provider
      : name
        ? models.filter((model) => model.id === name)
        : models;
  if (!matches.length)
    throw new Error(
      name
        ? `Model is not configured: ${name}`
        : "No model configured. Set options.model and a provider API key, or options.zpi.providers.",
    );
  if (name && !provider.length && matches.length > 1)
    throw new Error(`Ambiguous model: ${name}; use provider/model`);
  return matches[0];
}
export function thinkingLevel(options: Options): "off" | "low" | "medium" | "high" | "xhigh" | "max" {
  if (options.thinking?.type === "disabled" || options.maxThinkingTokens === 0) return "off";
  return options.effort ?? "medium";
}
export const sdkHome = (options: Options) => resolve(options.env?.HOME ?? homedir());
