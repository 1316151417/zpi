import { expect, it } from "vitest";
import { fetchChatGPTModels } from "../src/index.ts";

it.each([
  { metadata: { service_tiers: [{ id: "priority", name: "Fast" }] }, expected: ["priority"] },
  { metadata: { additional_speed_tiers: ["fast"] }, expected: ["priority"] },
  { metadata: { service_tiers: [] }, expected: [] },
  { metadata: { service_tiers: ["ultrafast"] }, expected: ["ultrafast"] },
])("respects account speed-tier metadata $metadata", async ({ metadata, expected }) => {
  const models = await fetchChatGPTModels("fake", async () =>
    Response.json({ models: [{ slug: "new-model", visibility: "list", ...metadata }] }),
  );
  expect(models[0].serviceTiers).toEqual(expected);
});

it("reads only visible account models without cache or local supplements", async () => {
  const models = await fetchChatGPTModels("fake-token", async (url, init) => {
    expect(String(url)).toBe("https://api.openai.com/v1/models");
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer fake-token");
    expect(init?.cache).toBe("no-store");
    return Response.json({
      models: [
        { slug: "hidden", visibility: "hide" },
        { slug: "new-model", visibility: "list" },
        {
          slug: "new-model",
          visibility: "list",
          supports_image_inputs: true,
          context_window: 1000000,
          max_output_tokens: 4096,
          support_verbosity: true,
        },
      ],
    });
  });
  expect(models).toHaveLength(1);
  expect(models[0]).toMatchObject({
    id: "new-model",
    input: ["text", "image"],
    contextWindow: 500000,
    maxTokens: 128000,
    compat: { supportsVerbosity: true },
  });
});

it("never substitutes presets for failed or empty ChatGPT account discovery", async () => {
  for (const response of [new Response(null, { status: 401 }), Response.json({ models: [] })])
    await expect(fetchChatGPTModels("fake", async () => response)).rejects.toThrow(
      "无法获取 ChatGPT 模型列表",
    );
});
